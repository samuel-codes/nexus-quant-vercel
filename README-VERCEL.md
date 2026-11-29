# NEXUS QUANT client · Vercel

1. Copy `config.vercel.example.js` to `config.js`.
2. Set your Ubuntu API origin (no `/api` suffix):

```js
window.NEXUS_API_BASE = 'https://nexusapi.apollobots.io';
```

3. Deploy this directory as a static Vercel project:

```bash
npx vercel login
npx vercel --prod
```

Vercel project settings: Root Directory = this directory, Framework = Other, Build Command = empty, Output Directory = `.`.

4. On the Ubuntu server, add the exact Vercel production origin to `server.allowed_origins`, restart, and enter `server.admin_token` in the login gate.

Deployment: client `https://nexus.apollobots.io`, API `https://nexusapi.apollobots.io`.

Full guide: `DEPLOY-UBUNTU.md` in `nexus-quant-server/bin/`.
