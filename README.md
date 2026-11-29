<div align="center">

<img src="https://capsule-render.vercel.app/api?type=waving&color=0:101D2C,45:173B4A,100:287C78&height=230&section=header&text=COZYLAND&fontSize=72&fontColor=F3F0E8&fontAlignY=38&desc=Your%20creative%20space%20for%20music%20and%20ideas&descAlignY=61&descSize=17&animation=fadeIn" width="100%" alt="Cozyland navy and teal banner"/>

### 🎙️ One idea. Two voices. A whole new way to explore music.

**An AI-powered, two-host music podcast studio.**

Turn music topics, instrument stories, artist journeys, and acoustics questions into conversations with Riya and Arjun.

<img src="https://img.shields.io/badge/AI-Google%20Gemini-8DAEAC?style=for-the-badge&labelColor=101D2C" alt="Google Gemini"/> <img src="https://img.shields.io/badge/FRONTEND-React%20%2B%20TypeScript-8DAEAC?style=for-the-badge&labelColor=101D2C" alt="React and TypeScript"/> <img src="https://img.shields.io/badge/BACKEND-Node%20%2B%20Express-D5D5C9?style=for-the-badge&labelColor=101D2C" alt="Node and Express"/>

[Open Cozyland](https://cozyland.ai.studio/) · [View the source code](https://github.com/Kevin-S1608/Cozyland-Studio)

</div>

---

## 🌿 About Cozyland

Cozyland is an AI-powered music podcast studio built with Google AI Studio. It creates a two-host podcast from a music-related topic or reference, with generated dialogue, AI speech, synchronized transcripts, and episode artwork.

The conversations are hosted by **Riya and Arjun**. Listeners can play an episode, follow the active transcript, jump to a selected moment, and ask follow-up questions about the discussion.

Cozyland is focused on making music, instruments, music traditions, artist stories, and acoustics easier and more enjoyable to explore.

## ✨ Features

- **Two-host podcast generation** — create a conversational episode featuring Riya and Arjun.
- **Music-focused topics** — explore instruments, music traditions, artist stories, music theory, and acoustics.
- **15 language options** — English, Hinglish, Tanglish, Hindi, Tamil, Telugu, Bengali, Marathi, Kannada, Malayalam, Gujarati, Punjabi, Odia, Urdu, and Assamese.
- **Episode length and style** — choose short, medium, or long duration and select a conversation style.
- **AI-generated host audio** — synthesize speech for both hosts and listen in the built-in audio player.
- **Synchronized transcript** — follow the conversation as the episode plays and seek to a selected dialogue turn.
- **Episode chapters** — navigate the discussion by its generated sections.
- **Episode artwork** — generate and update cover artwork for an episode.
- **Episode Q&A** — ask follow-up questions about the generated discussion.
- **Voice Studio** — adjust the host voice settings, preview voices, and manage saved voice presets. Authorized voice-sample calibration is available in the studio.
- **Audio Voice Lab** — work with uploaded audio for supported transcription, translation, analysis, and voice workflows.
- **Episode Library** — revisit saved episode information and manage your creations.
- **Google sign-in** — access your user-specific workspace and saved episode records.
- **Daily usage controls** — generation limits may apply and reset according to the app's UTC usage cycle.

## 🧭 How it works

| Step | What happens |
|:---:|---|
| **01 · Choose** | Enter a music topic or provide a reference. |
| **02 · Customize** | Select language, episode length, and conversation style. |
| **03 · Create** | Gemini helps plan and write the two-host conversation. |
| **04 · Listen** | Generate host speech and play the episode. |
| **05 · Explore** | Follow the transcript, navigate chapters, and ask episode-related questions. |

## 🧊 Studio workspace

- **Studio** — create a new music podcast and view recent episodes.
- **Transcript** — listen, follow the dialogue, navigate chapters, and ask follow-up questions.
- **Voice Studio** — configure Riya and Arjun's voices and manage voice presets.
- **Audio Voice Lab** — access the supported audio analysis and voice workflows.
- **Library** — revisit saved episodes.
- **Settings** — manage preferences and view usage information.

The interface supports light and dark themes. Studio preferences are saved for the signed-in user and/or locally in the browser, depending on the setting.

## ⚙️ Technology

| Area | Technologies |
|---|---|
| **Frontend** | React 19 · TypeScript · Vite |
| **AI platform** | Google AI Studio |
| **AI integration** | Google Gemini API · `@google/genai` |
| **Audio** | Gemini text-to-speech · Browser Audio APIs |
| **UI** | Tailwind CSS · Motion · Lucide React |
| **Backend** | Node.js · Express · TypeScript |
| **Authentication & database** | Firebase Authentication · Cloud Firestore |
| **Validation & uploads** | Zod · Multer |
| **Development** | Bun · TSX |

## 🏗️ Project structure

```text
Cozyland-Studio/
├── server/                 # API routes, AI pipeline, storage, and security
├── src/
│   ├── assets/             # Studio and host artwork
│   ├── components/         # Studio, player, transcript, voice, and library UI
│   ├── contexts/           # Authentication context
│   ├── lib/                # API, Firebase, storage, and utility modules
│   ├── types/              # Shared application types
│   ├── App.tsx             # Main application workspace
│   └── main.tsx            # Application entry point
├── public/                 # Static assets and SEO files
├── .env.example
├── index.html
├── package.json
├── server.ts               # Express server
└── vite.config.ts
```

## 🚀 Run locally

### 1. Clone the repository

```bash
git clone https://github.com/Kevin-S1608/Cozyland-Studio.git
cd Cozyland-Studio
```

### 2. Install dependencies

Bun is the recommended package manager.

```bash
bun install
```

### 3. Configure environment variables

Create a local `.env` file and add the server-side Gemini API key and the other configuration required by your environment:

```env
GEMINI_API_KEY=your_gemini_api_key
APP_URL=http://localhost:3000
```

Create a Gemini API key in [Google AI Studio](https://aistudio.google.com/app/apikey). Keep real credentials private. Never commit `.env` files or expose server-side keys in browser code.

Firebase Authentication and Firestore also require the appropriate project configuration.

### 4. Start the development server

```bash
bun run dev
```

Open the local address printed by the development server.

### 5. Build and type-check

```bash
bun run build
bun run lint
```

## 🔐 Security and data notes

- Gemini credentials belong in server-side environment variables or the hosting provider's secret manager.
- Never commit API keys, private credentials, personal records, or local environment files.
- Use only voice samples and recordings that you own or are explicitly authorized to use.
- Review generated material before publishing or sharing it.
- Episode records and transcripts are stored in the signed-in user's Firestore workspace. Audio-file availability can depend on the configured storage mode and the browser's local audio cache; it is not guaranteed across every device or deployment.

## 🗺️ Project direction

Cozyland's ongoing work is centered on the core music-podcast experience: dependable episode generation, natural two-host conversations, reliable audio playback, and a clear, accessible studio workflow. This README describes the current project scope rather than promising unimplemented features.

## 🤝 Contributing

Ideas, bug reports, and thoughtful improvements are welcome.

1. Fork the repository.
2. Create a branch: `git checkout -b feature/your-improvement`.
3. Commit your changes: `git commit -m "Add your improvement"`.
4. Push your branch: `git push origin feature/your-improvement`.
5. Open a pull request describing your changes.

## 📜 License

No license file is currently included in this repository. Until a license is added, standard copyright applies; reuse and redistribution are not automatically permitted.

---

<div align="center">

<img src="https://capsule-render.vercel.app/api?type=waving&color=0:287C78,55:173B4A,100:101D2C&height=155&section=footer" width="100%" alt="Cozyland teal and midnight blue footer"/>

### Make room for curiosity.

**Cozyland** — a little space for big ideas.

[Explore the repository](https://github.com/Kevin-S1608/Cozyland-Studio) · [Visit Cozyland](https://cozyland.ai.studio/)

<sub>Made with curiosity, creativity, and a little help from AI. ✨</sub>
</div>
