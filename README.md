<div align="center">

<img src="https://capsule-render.vercel.app/api?type=waving&color=0:101827,35:253B52,70:426C70,100:9AB7A5&height=260&section=header&text=COZYLAND%20STUDIO&fontSize=58&fontColor=F7F4EA&fontAlignY=36&desc=Turn%20curiosity%20into%20conversation.&descSize=18&descColor=E2EDE5&descAlignY=58&animation=fadeIn" width="100%" alt="Cozyland Studio — Turn curiosity into conversation" />

<br/>

### 🎙️ Your personal AI-powered music podcast studio

**One topic. Two hosts. A podcast worth pressing play on.**

Explore music, instruments, artists, traditions, theory, and acoustics through lively AI-generated conversations with **Riya & Arjun**.

<br/>

<a href="https://cozyland.ai.studio/"><img src="https://img.shields.io/badge/🚀%20LAUNCH%20COZYLAND-426C70?style=for-the-badge&labelColor=101827" alt="Launch Cozyland"/></a>
<a href="https://github.com/Kevin-S1608/Cozyland-Studio"><img src="https://img.shields.io/badge/💻%20SOURCE%20CODE-253B52?style=for-the-badge&labelColor=101827" alt="Source code"/></a>

<br/><br/>

<img src="https://img.shields.io/badge/BUILT%20WITH-Google%20Gemini-8AB7A0?style=flat-square&logo=googlegemini&logoColor=white" alt="Google Gemini"/>
<img src="https://img.shields.io/badge/FRONTEND-React%20%2B%20TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="React and TypeScript"/>
<img src="https://img.shields.io/badge/BACKEND-Node.js%20%2B%20Express-43853D?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node and Express"/>
<img src="https://img.shields.io/badge/DATABASE-Firebase-FFCA28?style=flat-square&logo=firebase&logoColor=222" alt="Firebase"/>

</div>

---

## 🌿 Welcome to Cozyland

Cozyland is an AI-powered **two-host music podcast generator** built with Google AI Studio and the Gemini ecosystem. Give it a music-related topic or reference, shape the episode to your taste, and create a conversation hosted by Riya and Arjun.

But Cozyland is more than a script generator. It brings together AI-written dialogue, synthesized host audio, a synchronized transcript, episode chapters, cover artwork, and follow-up Q&A in one creative workspace.

> 🎧 **The idea is simple:** make discovering music feel less like reading a textbook and more like listening to an engaging conversation.

## ✨ The experience at a glance

<table>
<tr>
<td width="50%" valign="top">

### 🎙️ Two-host conversations
Generate natural, back-and-forth podcast dialogue featuring Riya and Arjun.

### 🌍 Multilingual creation
Create episodes in **15 language options**, including English, Tamil, Hindi, Tanglish, Hinglish, Telugu, Malayalam, and more.

### 🎚️ Make it yours
Choose an episode duration and conversation style to shape the listening experience.

</td>
<td width="50%" valign="top">

### 🔊 AI-generated audio
Turn the generated conversation into host speech and listen with the built-in player.

### 📝 Synchronized transcript
Follow the dialogue as it plays and jump to a specific turn.

### 🧠 Keep exploring
Navigate episode chapters and ask follow-up questions about the discussion.

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 🎨 Episode artwork
Generate and update cover artwork for each episode.

### 🎛️ Voice Studio
Preview host voices, tune voice settings, and manage saved presets.

</td>
<td width="50%" valign="top">

### 📚 Your episode library
Revisit saved episode information and manage your creations.

### 🎧 Audio Voice Lab
Access supported audio transcription, translation, analysis, and voice workflows.

</td>
</tr>
</table>

## 🪄 From a thought to a podcast

```mermaid
flowchart TD
    A["💡 Choose a music topic"] --> B["🌍 Customize language & style"]
    B --> C["🤖 Gemini creates the conversation"]
    C --> D["🎙️ Riya & Arjun's dialogue"]
    D --> E["🔊 Generate host audio"]
    E --> F["🎧 Listen & follow the transcript"]
    F --> G["🧠 Explore chapters & ask questions"]
    G --> H["📚 Save it to your library"]
```

## 🎨 Inside the studio

| Workspace | What you can do |
|---|---|
| 🏡 **Studio** | Create a new music podcast and explore recent episodes |
| 📝 **Transcript** | Follow dialogue, navigate chapters, and ask questions |
| 🎛️ **Voice Studio** | Configure host voices and manage voice presets |
| 🎧 **Audio Voice Lab** | Use supported audio and voice workflows |
| 📚 **Library** | Revisit saved episode information |
| ⚙️ **Settings** | Manage preferences and view usage information |

Cozyland supports both **light and dark themes**. Sign-in and saved workspace features are powered by Firebase.

## 🧰 Technology stack

<div align="center">

| Layer | Tools & technologies |
|:---|:---|
| 🖥️ Frontend | React 19 · TypeScript · Vite |
| 🧠 AI platform | Google AI Studio · Google Gemini API · `@google/genai` |
| 🔊 Audio | Gemini text-to-speech · Browser Audio APIs |
| 🎨 UI | Tailwind CSS · Motion · Lucide React |
| ⚙️ Backend | Node.js · Express · TypeScript |
| 🔐 Auth & data | Firebase Authentication · Cloud Firestore |
| 🧩 Validation & uploads | Zod · Multer |
| 🛠️ Development | Bun · TSX |

</div>

## 🗂️ Project structure

```text
Cozyland-Studio/
├── server/                 # API routes, AI pipeline, storage & security
├── src/
│   ├── assets/             # Studio and host artwork
│   ├── components/         # Studio, player, transcript & voice UI
│   ├── contexts/           # Authentication context
│   ├── lib/                # API, Firebase, storage & utilities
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

## 🚀 Run it locally

### 1. Clone the project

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

Create a local `.env` file and provide the server-side Gemini key and the configuration required for your environment.

```env
GEMINI_API_KEY=your_gemini_api_key
APP_URL=http://localhost:3000
```

Get a Gemini API key from [Google AI Studio](https://aistudio.google.com/app/apikey). Firebase Authentication and Firestore also require the appropriate project configuration.

### 4. Start the development server

```bash
bun run dev
```

Open the local address printed by the development server.

### 5. Build and lint

```bash
bun run build
bun run lint
```

## 🔐 Security & responsible use

- 🔑 Keep API keys and private credentials on the server or in your hosting provider's secret manager.
- 🚫 Never commit real secrets or local `.env` files.
- 🎙️ Use only voice samples and recordings you own or are explicitly authorized to use.
- 📝 Review AI-generated material before publishing or sharing it.
- ☁️ Episode records and transcripts are stored in the signed-in user's Firestore workspace. Audio availability may depend on the configured storage mode and browser cache; cross-device availability is not guaranteed in every deployment.

## 🛣️ Project direction

Cozyland continues to focus on making the core podcast journey dependable and delightful: better episode generation, natural two-host conversations, reliable audio playback, and an accessible creative workspace.

This README describes the current project scope; it does not imply that unimplemented features are already available.

## 🤝 Contributing

Have an idea that could make Cozyland better? Contributions and thoughtful feedback are welcome!

1. Fork the repository.
2. Create a feature branch: `git checkout -b feature/your-improvement`.
3. Commit your changes: `git commit -m "Add your improvement"`.
4. Push your branch: `git push origin feature/your-improvement`.
5. Open a pull request with a clear description.

## 📜 License

No license file is currently included in this repository. Until a license is added, standard copyright applies; reuse and redistribution are not automatically permitted.

---

<div align="center">

<img src="https://capsule-render.vercel.app/api?type=waving&color=0:9AB7A5,35:426C70,70:253B52,100:101827&height=190&section=footer&text=Stay%20curious.%20Keep%20listening.&fontSize=28&fontColor=F7F4EA&fontAlignY=65" width="100%" alt="Stay curious. Keep listening."/>

### 🎧 A little space for big ideas.

**Made with creativity, curiosity, and a little help from AI.** ✨

[🌐 Visit Cozyland](https://cozyland.ai.studio/) &nbsp; · &nbsp; [💻 Explore the repository](https://github.com/Kevin-S1608/Cozyland-Studio)

<sub>Cozyland Studio · AI-powered music podcast generator</sub>

</div>
