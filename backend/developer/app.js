const loginCard = document.querySelector("#login-card");
const dashboard = document.querySelector("#dashboard");
const statusLine = document.querySelector("#status");
const lobbyBox = document.querySelector("#lobbies");
const playerBox = document.querySelector("#players");
const spawnButton = document.querySelector("#spawn-bot");

async function request(url, options = {}) {
    const response = await fetch(url, {
        ...options,
        credentials: "same-origin",
        headers: { "Accept": "application/json", ...(options.headers || {}) }
    });
    if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || `Request failed (${response.status})`);
    }
    return response.json();
}

function makeItem(title, lines, tag) {
    const article = document.createElement("article");
    article.className = "item";
    const heading = document.createElement("h3");
    heading.textContent = title;
    article.append(heading);
    if (tag) {
        const label = document.createElement("div");
        label.className = "tag";
        label.textContent = tag;
        article.append(label);
    }
    for (const line of lines) {
        const p = document.createElement("p");
        p.textContent = line;
        article.append(p);
    }
    return article;
}

async function loadOverview() {
    statusLine.textContent = "Refreshing server information...";
    try {
        const data = await request("/developer/api/overview");
        document.querySelector("#player-count").textContent = data.connectedPlayerCount;
        document.querySelector("#lobby-count").textContent = data.lobbyCount;
        lobbyBox.replaceChildren();
        if (!data.lobbies.length) {
            lobbyBox.textContent = "No active lobbies.";
        } else {
            for (const lobby of data.lobbies) {
                const names = lobby.players.map(p => `${p.nickname}${p.isHost ? " (host)" : ""}`).join(", ") || "No players";
                lobbyBox.append(makeItem(`${lobby.name} (${lobby.code})`, [`Host: ${lobby.hostNickname}`, `Players: ${lobby.playerCount}/${lobby.maxPlayers}`, `Members: ${names}`], `${lobby.visibility} · ${lobby.status}`));
            }
        }
        playerBox.replaceChildren();
        if (!data.connectedPlayers.length) {
            playerBox.textContent = "No connected guests.";
        } else {
            for (const player of data.connectedPlayers) playerBox.append(makeItem(player.nickname, [`Active connections: ${player.connectionCount}`]));
        }
        statusLine.textContent = `Updated ${new Date().toLocaleTimeString()}`;
        await loadBots();
    } catch (error) {
        statusLine.textContent = error.message;
    }
}

async function loadBots() {
    const box = document.querySelector("#bots");
    try {
        const [data, overview] = await Promise.all([request("/developer/api/bots"), request("/developer/api/overview")]);
        box.replaceChildren();
        if (!data.bots.length) {
            box.textContent = "No authenticated TestLab bots connected.";
            return;
        }
        for (const bot of data.bots) {
            const article = document.createElement("article");
            article.className = "item";
            const heading = document.createElement("h3");
            heading.textContent = bot.nickname;
            article.append(heading);
            const details = document.createElement("p");
            details.textContent = `Status: ${bot.connected ? "Connected" : "Offline"} · Connections: ${bot.connectionCount} · Lobby: ${bot.currentLobby ? `${bot.currentLobby.name} (${bot.currentLobby.code})` : "None"}`;
            article.append(details);
            const controls = document.createElement("div");
            controls.className = "bot-controls";
            const select = document.createElement("select");
            select.setAttribute("aria-label", `Choose a lobby for ${bot.nickname}`);
            const placeholder = document.createElement("option");
            placeholder.value = "";
            placeholder.textContent = "Select destination lobby";
            select.append(placeholder);
            for (const lobby of overview.lobbies) {
                if (lobby.status !== "WAITING" || lobby.playerCount >= lobby.maxPlayers) continue;
                const option = document.createElement("option");
                option.value = lobby.code;
                option.textContent = `${lobby.name} (${lobby.code}) · ${lobby.playerCount}/${lobby.maxPlayers}`;
                select.append(option);
            }
            controls.append(select);
            const join = document.createElement("button");
            join.type = "button";
            join.textContent = "Join lobby";
            join.disabled = !bot.connected || !!bot.currentLobby;
            join.addEventListener("click", () => runBotAction(bot, "join", { lobbyCode: select.value }, select));
            controls.append(join);
            const leave = document.createElement("button");
            leave.type = "button";
            leave.className = "secondary";
            leave.textContent = "Leave lobby";
            leave.disabled = !bot.connected || !bot.currentLobby;
            leave.addEventListener("click", () => runBotAction(bot, "leave", {}));
            controls.append(leave);
            const disconnect = document.createElement("button");
            disconnect.type = "button";
            disconnect.className = "danger";
            disconnect.textContent = "Disconnect";
            disconnect.disabled = !bot.connected;
            disconnect.addEventListener("click", () => {
                if (confirm(`Disconnect TestLab bot ${bot.nickname}?`)) runBotAction(bot, "disconnect", {});
            });
            controls.append(disconnect);
            article.append(controls);
            box.append(article);
        }
    } catch (error) {
        box.textContent = error.message;
    }
}

async function runBotAction(bot, action, payload, select) {
    if (action === "join" && !select?.value) {
        statusLine.textContent = "Choose a destination lobby first.";
        return;
    }
    try {
        const data = await request(`/developer/api/bots/${encodeURIComponent(bot.guestId)}/${action}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });
        statusLine.textContent = data.message;
        await loadOverview();
    } catch (error) {
        statusLine.textContent = error.message;
    }
}

async function spawnBot() {
    if (spawnButton.disabled) return;
    spawnButton.disabled = true;
    spawnButton.textContent = "Spawning...";
    statusLine.textContent = "Creating an authenticated TestLab bot...";
    try {
        const data = await request("/developer/api/bots/spawn", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({})
        });
        statusLine.textContent = data.message;
        await loadOverview();
    } catch (error) {
        statusLine.textContent = error.message;
    } finally {
        spawnButton.disabled = false;
        spawnButton.textContent = "Spawn Bot";
    }
}

async function init() {
    try {
        const data = await request("/auth/me");
        loginCard.hidden = true;
        dashboard.hidden = false;
        document.querySelector("#welcome").textContent = `Signed in as @${data.user.login}`;
        await loadOverview();
    } catch {
        loginCard.hidden = false;
        dashboard.hidden = true;
    }
}

document.querySelector("#refresh").addEventListener("click", loadOverview);
document.querySelector("#refresh-bots").addEventListener("click", loadBots);
spawnButton.addEventListener("click", spawnBot);
document.querySelector("#logout").addEventListener("click", async () => {
    try {
        await request("/auth/logout", { method: "POST" });
        location.reload();
    } catch (error) {
        statusLine.textContent = error.message;
    }
});

init();
