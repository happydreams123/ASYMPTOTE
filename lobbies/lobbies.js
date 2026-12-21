const joinButton = document.querySelector(".join-btn");
const passwordRow = document.querySelector("#lobby-password-row");
const lobbyInfo = joinButton.closest(".lobby-info");

const closePasswordRow = () => {
    joinButton.setAttribute("aria-expanded", "false");
    passwordRow.classList.remove("is-open");
    passwordRow.classList.remove("particles-visible");
    passwordRow.setAttribute("aria-hidden", "true");
    passwordRow.inert = true;
    lobbyInfo.classList.remove("is-expanded");
};

joinButton.addEventListener("click", (event) => {
    event.stopPropagation();

    if (joinButton.getAttribute("aria-expanded") === "true") {
        closePasswordRow();
        return;
    }

    joinButton.setAttribute("aria-expanded", "true");
    passwordRow.classList.add("is-open");
    passwordRow.setAttribute("aria-hidden", "false");
    passwordRow.inert = false;
    lobbyInfo.classList.add("is-expanded");

    passwordRow.querySelector("input").focus();
});

passwordRow.addEventListener("transitionend", (event) => {
    if (
        event.target === passwordRow &&
        event.propertyName === "max-height" &&
        passwordRow.classList.contains("is-open")
    ) {
        passwordRow.classList.add("particles-visible");
    }
});

document.addEventListener("click", (event) => {
    if (!passwordRow.contains(event.target)) {
        closePasswordRow();
    }
});