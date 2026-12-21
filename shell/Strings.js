.pragma library
// The texts of the app window in English and Greek (the same keys as app/ui/i18n/*.json). The overlay has no language
// files: another UI language gets English. `lang` is the code of the UI language ("el", "en", ...).

const EN = {
  "panel.typeMessage": "Say or type to Pilot…",
  "panel.empty": "Your results show here.",
  "panel.copy": "Copy",
  "panel.again": "Run again",
  "panel.back": "Back",
  "panel.all": "All settings",
  "panel.stop": "Stop",
  "panel.mic": "Microphone",
  "panel.agent": "Agent",
  "panel.dictate": "Dictate",
  "cap.voice": "Voice reply",
  "cap.language": "Language",
  "cap.popup": "Popup size",
  "cap.mode": "Mode",
  "cap.on": "On",
  "cap.off": "Off",
  "cap.auto": "Auto",
  "cap.el": "Greek",
  "cap.mix": "Greek+English",
  "hint.1": "You can change Pilot by speaking, for example “make the popup bigger”.",
  "hint.2": "Say “turn the voice reply off” and Pilot changes it for you.",
  "hint.3": "Say “set the language to Greek” to change what Pilot listens for.",
  "settings.title": "All settings",
  "settings.search": "Search settings",
  "settings.info": "Show help",
  "settings.loading": "Loading the settings.",
  "settings.off": "Pilot is not running.",
  "settings.noMatch": "No setting matches your search.",
  "settings.advanced": "Advanced settings",
  "settings.fewer": "Fewer settings"
}

const EL = {
  "panel.typeMessage": "Πες ή γράψε στο Pilot…",
  "panel.empty": "Τα αποτελέσματά σου εμφανίζονται εδώ.",
  "panel.copy": "Αντιγραφή",
  "panel.again": "Εκτέλεση ξανά",
  "panel.back": "Πίσω",
  "panel.all": "Όλες οι ρυθμίσεις",
  "panel.stop": "Διακοπή",
  "panel.mic": "Μικρόφωνο",
  "panel.agent": "Πράκτορας",
  "panel.dictate": "Υπαγόρευση",
  "cap.voice": "Φωνή",
  "cap.language": "Γλώσσα",
  "cap.popup": "Pop-up",
  "cap.mode": "Λειτουργία",
  "cap.on": "Ενεργό",
  "cap.off": "Ανενεργό",
  "cap.auto": "Αυτόματα",
  "cap.el": "Ελληνικά",
  "cap.mix": "Ελληνικά+English",
  "hint.1": "Μπορείς να αλλάξεις το Pilot μιλώντας, π.χ. «κάνε το pop-up μεγαλύτερο».",
  "hint.2": "Πες «κλείσε τη φωνητική απάντηση» και το Pilot την αλλάζει.",
  "hint.3": "Πες «βάλε τη γλώσσα στα ελληνικά» για να αλλάξει η γλώσσα ακρόασης.",
  "settings.title": "Όλες οι ρυθμίσεις",
  "settings.search": "Αναζήτηση ρυθμίσεων",
  "settings.info": "Εμφάνιση βοήθειας",
  "settings.loading": "Φόρτωση των ρυθμίσεων.",
  "settings.off": "Το Pilot δεν τρέχει.",
  "settings.noMatch": "Καμία ρύθμιση δεν ταιριάζει με την αναζήτηση.",
  "settings.advanced": "Σύνθετες ρυθμίσεις",
  "settings.fewer": "Λιγότερες ρυθμίσεις"
}

function tr(lang, key) {
  const t = lang === "el" ? EL : EN
  if (Object.prototype.hasOwnProperty.call(t, key)) return t[key]
  return Object.prototype.hasOwnProperty.call(EN, key) ? EN[key] : key
}

// The UI language code: the uiLanguage setting, or for "auto" the language of the system locale ("el_GR" -> "el").
function code(setting, locale) {
  const s = typeof setting === "string" && setting !== "auto" ? setting : String(locale || "en")
  return s.toLowerCase().split(/[-_.@]/)[0] || "en"
}

// The words of an answer, each with the space after it; the typing effect shows the first n of them.
function words(text) { return String(text).match(/\S+\s*/g) || [] }
// Length of the typing effect: 28 ms per word, at most 1.2 s in all.
function typingMs(count) { return Math.min(1200, count * 28) }
