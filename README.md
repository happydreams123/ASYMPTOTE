# ASYMPTOTE
An online web game I hope to make by myself. A small online multiplayer social deduction murder game similar to Among Us, more like M4tchbox on Minecraft.

[https://happydreams123.github.io/ASYMPTOTE/frontpage/frontpage.html](https://happydreams123.github.io/ASYMPTOTE/frontpage/frontpage.html)

## Secure TestLab bot control

TestLab bots must authenticate with the backend-only `TESTLAB_BOT_TOKEN`. Set the same 64-character hexadecimal secret as an environment variable in Render and in the Codespaces environment used to run TestLab. Do not commit the secret, place it in frontend files, or send it in chat. Generate a secret with `openssl rand -hex 32`. The developer dashboard only exposes authenticated TestLab clients to Bot Control; guest nicknames are not used as proof of bot identity.

The authenticated developer dashboard can also spawn one TestLab bot per click. Panel-spawned bots are limited to 10 concurrent instances and run as server-managed Socket.IO clients; they are removed when disconnected or when the backend restarts.
