(() => {
    "use strict";

    const NICKNAME_KEY = "asymptote.nickname";
    const GUEST_ID_KEY = "asymptote.guestId";
    const ACCEPTED_IDENTITY_KEY = "asymptote.acceptedIdentity";

    const trigger = document.querySelector("#nickname-trigger");
    const triggerLabel = document.querySelector("#nickname-trigger-label");
    const panel = document.querySelector("#nickname-panel");
    const form = document.querySelector("#nickname-form");
    const input = document.querySelector("#nickname-input");
    const forgetButton = document.querySelector("#nickname-forget");
    const error = document.querySelector("#nickname-error");

    if (!trigger || !triggerLabel || !panel || !form || !input || !forgetButton || !error) {
        return;
    }

    function getStored(key) {
        try {
            return localStorage.getItem(key) || "";
        } catch (storageError) {
            console.warn("ASYMPTOTE could not access local storage:", storageError);
            return "";
        }
    }

    function createGuestId() {
        if (!window.crypto?.randomUUID) {
            throw new Error("This browser cannot generate a secure guest ID.");
        }
        return window.crypto.randomUUID();
    }

    function ensureGuestId() {
        let guestId = getStored(GUEST_ID_KEY);
        if (!guestId) {
            guestId = createGuestId();
            localStorage.setItem(GUEST_ID_KEY, guestId);
        }
        return guestId;
    }

    function setError(message) {
        error.textContent = message;
        error.hidden = !message;
    }

    function getAcceptedIdentity() {
        try {
            return JSON.parse(getStored(ACCEPTED_IDENTITY_KEY) || "null");
        } catch {
            return null;
        }
    }

    function refreshNicknameDisplay() {
        const nickname = getStored(NICKNAME_KEY);
        const guestId = getStored(GUEST_ID_KEY);
        const accepted = getAcceptedIdentity();
        const isAccepted = Boolean(
            nickname &&
            guestId &&
            accepted &&
            accepted.guestId === guestId &&
            accepted.nickname === nickname
        );

        // Never display a nickname as active until the server has accepted it.
        triggerLabel.textContent = isAccepted ? nickname : "Choose a nickname";
        input.value = nickname;
        forgetButton.disabled = !nickname && !guestId;
        forgetButton.style.opacity = (nickname || guestId) ? "1" : "0.5";
    }

    window.addEventListener("asymptote:identity-accepted", refreshNicknameDisplay);
    window.addEventListener("asymptote:identity-rejected", refreshNicknameDisplay);

    function setPanelOpen(open) {
        panel.hidden = !open;
        trigger.setAttribute("aria-expanded", String(open));
        if (open) {
            input.focus();
            input.select();
        }
    }

    trigger.addEventListener("click", () => {
        const willOpen = panel.hidden;
        setError("");
        setPanelOpen(willOpen);
    });

    form.addEventListener("submit", (event) => {
        event.preventDefault();

        const nickname = input.value.trim();

        if (nickname.length < 3 || nickname.length > 16) {
            setError("Nicknames must be between 3 and 16 characters.");
            return;
        }

        if (!/^[A-Za-z0-9 _-]+$/.test(nickname)) {
            setError("Use only letters, numbers, spaces, underscores, and hyphens.");
            return;
        }

        try {
            localStorage.setItem(NICKNAME_KEY, nickname);
            const guestId = ensureGuestId();

            // The lobby page listens for this event and registers with Socket.IO.
            window.dispatchEvent(new CustomEvent("asymptote:identity-updated", {
                detail: { guestId, nickname }
            }));
        } catch (storageError) {
            setError(storageError.message || "Your browser could not save this identity.");
            return;
        }

        refreshNicknameDisplay();
        setError("");
        setPanelOpen(false);
    });

    forgetButton.addEventListener("click", () => {
        const nickname = getStored(NICKNAME_KEY);
        const guestId = getStored(GUEST_ID_KEY);

        if (!nickname && !guestId) {
            setError("There is no saved identity to forget.");
            return;
        }

        const confirmed = window.confirm(
            "Forget your saved nickname and guest ID on this device? The connected server will also be asked to discard this temporary identity."
        );

        if (!confirmed) return;

        try {
            localStorage.removeItem(NICKNAME_KEY);
            localStorage.removeItem(GUEST_ID_KEY);
            localStorage.removeItem(ACCEPTED_IDENTITY_KEY);

            window.dispatchEvent(new CustomEvent("asymptote:identity-forgotten", {
                detail: { guestId }
            }));
        } catch (storageError) {
            setError("Your browser could not clear the saved identity.");
            return;
        }

        refreshNicknameDisplay();
        setError("Saved nickname and guest ID cleared from this device.");
        input.value = "";
    });

    document.addEventListener("click", (event) => {
        if (!panel.hidden && !event.target.closest(".nickname-widget")) {
            setPanelOpen(false);
        }
    });

    document.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && !panel.hidden) {
            setPanelOpen(false);
            trigger.focus();
        }
    });

    // Upgrade an already-saved nickname from the previous version.
    if (getStored(NICKNAME_KEY) && !getStored(GUEST_ID_KEY)) {
        try {
            ensureGuestId();
        } catch (error) {
            console.warn("Could not create a guest ID yet:", error);
        }
    }

    refreshNicknameDisplay();
})();
