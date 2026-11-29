import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {
  commitPodcastGeneration,
  completeAudioGeneration,
  failAudioGeneration,
  getDailyLimitsConfig,
  getUserUsageSummary,
  releasePodcastGeneration,
  reserveAudioGeneration,
  reservePodcastGeneration,
  resetInProcessUsageLocks,
} from '../usageLimits.ts';
import { getUserUsageFilePath } from '../storage.ts';

function getDataRoot(): string {
  return process.env.COZYLAND_DATA_DIR
    ? path.resolve(process.env.COZYLAND_DATA_DIR)
    : path.resolve(process.cwd(), '.cozyland-data');
}

async function cleanupUsers(uids: string[]): Promise<void> {
  const root = getDataRoot();
  await Promise.all(
    uids.map((uid) => fs.rm(path.join(root, 'users', uid), { recursive: true, force: true }))
  );
}

async function withProdDefaultEnv<T>(fn: () => Promise<T>): Promise<T> {
  const prevPod = process.env.COZYLAND_DAILY_PODCAST_LIMIT;
  const prevAud = process.env.COZYLAND_DAILY_AUDIO_LIMIT;
  delete process.env.COZYLAND_DAILY_PODCAST_LIMIT;
  delete process.env.COZYLAND_DAILY_AUDIO_LIMIT;
  try {
    return await fn();
  } finally {
    if (prevPod === undefined) delete process.env.COZYLAND_DAILY_PODCAST_LIMIT;
    else process.env.COZYLAND_DAILY_PODCAST_LIMIT = prevPod;
    if (prevAud === undefined) delete process.env.COZYLAND_DAILY_AUDIO_LIMIT;
    else process.env.COZYLAND_DAILY_AUDIO_LIMIT = prevAud;
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to resolve ephemeral port')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

test('production defaults enforce 3 podcasts/day and 3 AI audios/day independently per user and reset at 00:00 UTC', async () => {
  const uidA = `test-prod-a-${Date.now()}`;
  const uidB = `test-prod-b-${Date.now()}`;
  resetInProcessUsageLocks();

  await withProdDefaultEnv(async () => {
    try {
      const cfg = getDailyLimitsConfig();
      assert.equal(cfg.podcastDailyLimit, 3);
      assert.equal(cfg.audioDailyLimit, 3);

      const day1 = new Date('2026-11-29T23:55:00.000Z');
      const day2 = new Date('2026-11-30T00:00:01.000Z');

      // 1. Podcast quota: 3 successes reach limit; 4th is rejected cleanly with 429
      for (let i = 1; i <= 3; i++) {
        const res = await reservePodcastGeneration(uidA, `pod-req-${i}`, day1);
        await commitPodcastGeneration(uidA, res.token, day1);
      }
      await assert.rejects(
        () => reservePodcastGeneration(uidA, 'pod-req-4', day1),
        (err: { statusCode?: number; code?: string }) =>
          err.statusCode === 429 && err.code === 'PODCAST_DAILY_LIMIT_REACHED'
      );

      // Audio quota for User A is still completely untouched (0/3 remaining=3)
      const summaryAfterPods = await getUserUsageSummary(uidA, day1);
      assert.equal(summaryAfterPods.podcast.used, 3);
      assert.equal(summaryAfterPods.podcast.remaining, 0);
      assert.equal(summaryAfterPods.audio.used, 0);
      assert.equal(summaryAfterPods.audio.remaining, 3);

      // User B is completely independent of User A
      const summaryB = await getUserUsageSummary(uidB, day1);
      assert.equal(summaryB.podcast.used, 0);
      assert.equal(summaryB.podcast.remaining, 3);

      // 2. Failed podcast request consumes ZERO usage
      const failPodRes = await reservePodcastGeneration(uidB, 'pod-fail-1', day1);
      const afterFailPod = await releasePodcastGeneration(uidB, failPodRes.token, day1);
      assert.equal(afterFailPod.podcast.used, 0);
      assert.equal(afterFailPod.podcast.remaining, 3);

      // 3. Failed audio request consumes ZERO usage; successful audio consumes 1 slot each up to 3
      await reserveAudioGeneration(uidA, 'ep-fail-1', day1);
      const afterFailAudio = await failAudioGeneration(uidA, 'ep-fail-1', 'Simulated TTS outage', day1);
      assert.equal(afterFailAudio.audio.used, 0);
      assert.equal(afterFailAudio.audio.remaining, 3);

      for (let i = 1; i <= 3; i++) {
        await reserveAudioGeneration(uidA, `ep-ok-${i}`, day1);
        await completeAudioGeneration(uidA, `ep-ok-${i}`, day1);
      }
      await assert.rejects(
        () => reserveAudioGeneration(uidA, 'ep-ok-4', day1),
        (err: { statusCode?: number; code?: string }) =>
          err.statusCode === 429 && err.code === 'AUDIO_DAILY_LIMIT_REACHED'
      );

      // 4. UTC midnight rollover resets both podcast and audio counters to 0/3
      const resetSummary = await getUserUsageSummary(uidA, day2);
      assert.equal(resetSummary.dateKeyUtc, '2026-11-30');
      assert.equal(resetSummary.podcast.used, 0);
      assert.equal(resetSummary.podcast.remaining, 3);
      assert.equal(resetSummary.audio.used, 0);
      assert.equal(resetSummary.audio.remaining, 3);
    } finally {
      resetInProcessUsageLocks();
      await cleanupUsers([uidA, uidB]);
    }
  });
});

test('concurrent reservation calls cannot bypass 3/3 daily limits and legacy prepaid retries remain honored', async () => {
  const uid = `test-prod-race-${Date.now()}`;
  const uidLegacy = `test-prod-legacy-${Date.now()}`;
  resetInProcessUsageLocks();

  await withProdDefaultEnv(async () => {
    try {
      const now = new Date('2026-11-29T12:00:00.000Z');

      // Fire 6 concurrent podcast reservations simultaneously
      const podResults = await Promise.allSettled(
        Array.from({ length: 6 }, (_, idx) => reservePodcastGeneration(uid, `race-pod-${idx}`, now))
      );
      const podOk = podResults.filter((r) => r.status === 'fulfilled');
      const podRejected = podResults.filter((r) => r.status === 'rejected');
      assert.equal(podOk.length, 3);
      assert.equal(podRejected.length, 3);

      // Fire 6 concurrent audio reservations simultaneously for distinct episodes
      const audResults = await Promise.allSettled(
        Array.from({ length: 6 }, (_, idx) => reserveAudioGeneration(uid, `race-ep-${idx}`, now))
      );
      const audOk = audResults.filter((r) => r.status === 'fulfilled');
      const audRejected = audResults.filter((r) => r.status === 'rejected');
      assert.equal(audOk.length, 3);
      assert.equal(audRejected.length, 3);

      // Legacy usage record written before slotReservedThisAttempt still permits free retry for failed job
      const legacyFile = await getUserUsageFilePath(uidLegacy);
      await fs.mkdir(path.dirname(legacyFile), { recursive: true });
      await fs.writeFile(
        legacyFile,
        JSON.stringify({
          dateKeyUtc: '2026-11-29',
          podcastCount: 3,
          completedPodcastRequestIds: ['p1', 'p2', 'p3'],
          inFlightPodcastTokens: [],
          audioReservedCount: 3,
          audioJobs: {
            'legacy-failed-ep': {
              status: 'failed',
              reservedDateKey: '2026-11-29',
              attempts: 1,
              updatedAt: '2026-11-29T10:00:00.000Z',
            },
          },
        }),
        'utf8'
      );

      const legacySummary = await getUserUsageSummary(uidLegacy, now);
      assert.deepEqual(legacySummary.failedAudioEpisodeIds, ['legacy-failed-ep']);

      const retryRes = await reserveAudioGeneration(uidLegacy, 'legacy-failed-ep', now);
      assert.equal(retryRes.consumedAdditional, false);
      assert.equal(retryRes.usage.audio.used, 3);
    } finally {
      resetInProcessUsageLocks();
      await cleanupUsers([uid, uidLegacy]);
    }
  });
});

test('release parity: package scripts, SEO/favicon files, zero 3D/Three.js, zero client-side Gemini keys', async () => {
  const pkg = JSON.parse(await fs.readFile(path.resolve(process.cwd(), 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
    dependencies: Record<string, string>;
  };
  assert.equal(pkg.scripts.start, 'node server.ts');
  assert.ok(!pkg.scripts.start.includes('COZYLAND_DAILY_PODCAST_LIMIT=10'));
  assert.ok(!pkg.scripts.start.includes('COZYLAND_DAILY_AUDIO_LIMIT=5'));
  assert.equal(pkg.dependencies.three, undefined);

  const indexHtml = await fs.readFile(path.resolve(process.cwd(), 'index.html'), 'utf8');
  assert.ok(indexHtml.includes('href="/favicon-192.png"'));
  assert.ok(indexHtml.includes('href="/favicon.ico"'));
  assert.ok(indexHtml.includes('rel="canonical" href="https://cozyland.ai.studio/"'));

  const favIco = await fs.readFile(path.resolve(process.cwd(), 'public/favicon.ico'));
  assert.equal(favIco.readUInt16LE(0), 0);
  assert.equal(favIco.readUInt16LE(2), 1); // ICO type
  assert.equal(favIco.readUInt16LE(4), 3); // 16, 32, 48

  const favPng = await fs.readFile(path.resolve(process.cwd(), 'public/favicon-192.png'));
  assert.equal(favPng.subarray(0, 4).toString('hex'), '89504e47'); // PNG signature
  assert.equal(favPng.readUInt32BE(16), 192);
  assert.equal(favPng.readUInt32BE(20), 192);

  // Ensure src/ contains zero Three.js imports or Gemini SDK/secret references
  const srcFiles: string[] = [];
  const walk = async (dir: string) => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else if (/\.(ts|tsx)$/.test(e.name)) srcFiles.push(full);
    }
  };
  await walk(path.resolve(process.cwd(), 'src'));
  for (const file of srcFiles) {
    const content = await fs.readFile(file, 'utf8');
    assert.ok(!content.includes('GEMINI_API_KEY'), `Client file leaked GEMINI_API_KEY: ${file}`);
    assert.ok(!content.includes('@google/genai'), `Client file imports @google/genai: ${file}`);
    assert.ok(!/from\s+['"]three['"]/.test(content), `Client file imports three: ${file}`);
  }
});

test('production HTTP server serves static SEO/favicon routes and rejects unauthenticated or missing /api/* with JSON (not HTML)', async () => {
  const distIndex = path.resolve(process.cwd(), 'dist/index.html');
  try {
    await fs.access(distIndex);
  } catch {
    assert.fail('dist/index.html must exist before running production server HTTP verification (run npm run build).');
  }

  const port = await getFreePort();
  const child = spawn('node', ['server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let bootLogs = '';
  child.stdout?.on('data', (d) => {
    bootLogs += d.toString();
  });
  child.stderr?.on('data', (d) => {
    bootLogs += d.toString();
  });

  try {
    const deadline = Date.now() + 8000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${baseUrl}/api/health`);
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {
        // Retry until server binds
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    assert.ok(ready, `Production server failed to listen on port ${port}. Logs: ${bootLogs}`);

    // 1. Health check returns JSON
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = (await healthRes.json()) as { ok?: boolean; service?: string; firebaseProjectId?: string };
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.service, 'cozyland-studio');

    // 2. Unauthenticated API calls return JSON 401 (never HTML or 200)
    const usageRes = await fetch(`${baseUrl}/api/usage`);
    assert.equal(usageRes.status, 401);
    assert.ok((usageRes.headers.get('content-type') || '').includes('application/json'));
    const usageBody = (await usageRes.json()) as { code?: string };
    assert.equal(usageBody.code, 'AUTH_REQUIRED');

    // 3. Unknown API endpoint rejects with JSON (never SPA HTML fallback)
    const missingApi = await fetch(`${baseUrl}/api/does-not-exist`, {
      headers: { Authorization: 'Bearer invalid-token' },
    });
    assert.equal(missingApi.status, 401);
    assert.ok((missingApi.headers.get('content-type') || '').includes('application/json'));

    // 4. Homepage HTML, robots.txt, sitemap.xml, and real favicon binaries
    const homeRes = await fetch(`${baseUrl}/`);
    assert.equal(homeRes.status, 200);
    assert.ok((homeRes.headers.get('content-type') || '').includes('text/html'));
    const homeHtml = await homeRes.text();
    assert.ok(homeHtml.includes('/favicon-192.png'));
    assert.ok(homeHtml.includes('/favicon.ico'));

    const robotsRes = await fetch(`${baseUrl}/robots.txt`);
    assert.equal(robotsRes.status, 200);
    assert.ok((robotsRes.headers.get('content-type') || '').includes('text/plain'));
    assert.ok((await robotsRes.text()).includes('Allow: /'));

    const sitemapRes = await fetch(`${baseUrl}/sitemap.xml`);
    assert.equal(sitemapRes.status, 200);
    assert.ok((sitemapRes.headers.get('content-type') || '').includes('xml'));

    const favIcoRes = await fetch(`${baseUrl}/favicon.ico`);
    assert.equal(favIcoRes.status, 200);
    assert.ok(!(favIcoRes.headers.get('content-type') || '').includes('text/html'));
    const favIcoBuf = Buffer.from(await favIcoRes.arrayBuffer());
    assert.equal(favIcoBuf.readUInt16LE(2), 1);

    const favPngRes = await fetch(`${baseUrl}/favicon-192.png`);
    assert.equal(favPngRes.status, 200);
    assert.ok((favPngRes.headers.get('content-type') || '').includes('image/png'));
    const favPngBuf = Buffer.from(await favPngRes.arrayBuffer());
    assert.equal(favPngBuf.subarray(0, 4).toString('hex'), '89504e47');
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      child.once('exit', resolve);
      setTimeout(resolve, 1500);
    });
  }
});
