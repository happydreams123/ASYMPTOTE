(() => {
    "use strict";

    const DEVELOPER_PANEL_URL = "https://asymptote-backend.onrender.com/developer/";
    const WINDOW_NAME = "ASYMPTOTEDeveloperConsole";
    const WINDOW_FEATURES = "popup=yes,width=1100,height=800,resizable=yes,scrollbars=yes";

    let developerWindow = null;

    document.addEventListener("keydown", (event) => {
        if (
            !event.ctrlKey ||
            !event.shiftKey ||
            event.altKey ||
            event.metaKey ||
            event.key.toLowerCase() !== "d"
        ) {
            return;
        }

        const target = event.target;
        const isEditing = target instanceof HTMLElement && (
            target.isContentEditable ||
            ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)
        );

        if (isEditing) return;

        event.preventDefault();

        if (developerWindow && !developerWindow.closed) {
            developerWindow.focus();
            return;
        }

        developerWindow = window.open(
            DEVELOPER_PANEL_URL,
            WINDOW_NAME,
            WINDOW_FEATURES
        );

        if (developerWindow) {
            // The console does not need access to the game page that opened it.
            developerWindow.opener = null;
        }
    });
})();
