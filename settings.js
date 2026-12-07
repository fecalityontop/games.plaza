// Shared tab-cloak handling for the home, game, and settings pages.
(function () {
    const STORAGE_KEY = "gpSettings";
    const DEFAULT_CLOAK = "google";

    function readSettings() {
        try {
            return JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") || {};
        } catch (e) {
            return {};
        }
    }

    function cloakValue() {
        const value = readSettings().cloak;
        return value === "none" || value === "google" || value === "focus"
            ? value
            : DEFAULT_CLOAK;
    }

    function applyCloak(value) {
        const favi = document.querySelector("link[rel*='icon']");
        if (!favi) return;
        if (value === "none") {
            favi.href = "favicon.ico";
            document.title = "games.plaza";
        } else if (value === "focus") {
            favi.href = "favicon3.ico";
            document.title = "Portal";
        } else {
            favi.href = "favicon2.ico";
            document.title = "Google";
        }
    }

    function setCloak(value) {
        const settings = readSettings();
        settings.cloak = value;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
        applyCloak(value);
    }

    window.setCloak = setCloak;

    const select = document.getElementById("set-cloak");
    if (select) {
        select.value = cloakValue();
        applyCloak(select.value);
        select.addEventListener("change", function (event) {
            setCloak(event.target.value);
        });
    } else {
        applyCloak(cloakValue());
    }
})();

// Maintenance actions: clear the Cache API, wipe localStorage, and drop the
// service worker registration.
(function () {
    const status = document.getElementById("settings-status");

    function report(message) {
        if (status) status.textContent = message;
    }

    function wire(button, confirmMessage, action) {
        if (!button) return;
        button.addEventListener("click", async function () {
            if (!window.confirm(confirmMessage)) return;
            button.disabled = true;
            report("Working...");
            try {
                report(await action());
            } catch (e) {
                report("Something went wrong: " + (e && e.message ? e.message : e));
            } finally {
                button.disabled = false;
            }
        });
    }

    wire(
        document.getElementById("clear-cache"),
        "Clear all cached files? Games and assets will be downloaded again when needed.",
        async function () {
            if (!("caches" in window)) return "This browser does not support the Cache API.";
            const keys = await caches.keys();
            await Promise.all(keys.map(function (key) { return caches.delete(key); }));
            return keys.length
                ? "Cleared " + keys.length + (keys.length === 1 ? " cache." : " caches.")
                : "There were no caches to clear.";
        }
    );

    wire(
        document.getElementById("clear-storage"),
        "Clear all local storage? This also resets your tab cloak and other saved settings.",
        async function () {
            localStorage.clear();
            return "Local storage cleared.";
        }
    );

    wire(
        document.getElementById("unregister-sw"),
        "Unregister the service worker? Offline caching will stop until it registers again.",
        async function () {
            if (!("serviceWorker" in navigator)) return "Service workers are not supported in this browser.";
            const registrations = await navigator.serviceWorker.getRegistrations();
            if (!registrations.length) return "No service worker is registered.";
            await Promise.all(registrations.map(function (registration) {
                return registration.unregister();
            }));
            return "Service worker unregistered. It may register again on the next page load.";
        }
    );
})();
