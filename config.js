/**
 * SquadSlot Configuration
 * -----------------------
 * Edit this file to customize your squad name, players, optional PIN,
 * Discord webhook, or paste your Firebase config to enable live sync
 * across all 5 friends' phones & PCs.
 */
window.SQUAD_CONFIG = {
  // Display title shown in the app header
  appTitle: "SquadSlot",
  accountLabel: "Shared Game Account",

  // Optional 4-digit PIN (e.g. "4821"). Leave empty "" to disable.
  roomPin: "",

  // Your 5 squad members
  members: [
    { id: "shield", name: "Shield", color: "#6366F1", emoji: "🛡️" },
    { id: "akku",   name: "Akku",   color: "#10B981", emoji: "⚡" },
    { id: "achu",   name: "Achu",   color: "#F59E0B", emoji: "🔥" },
    { id: "sanju",  name: "Sanju",  color: "#EC4899", emoji: "🎯" },
    { id: "suvi",   name: "Suvi",   color: "#06B6D4", emoji: "🚀" }
  ],

  // Quick session duration options (in minutes; null = No limit)
  durationOptions: [
    { label: "30m", value: 30 },
    { label: "1h",  value: 60 },
    { label: "2h",  value: 120 },
    { label: "3h",  value: 180 },
    { label: "No limit", value: null }
  ],

  // Quick status tags shown when checking in
  statusTags: ["Playing", "Ranked", "Dailies", "Grinding", "AFK soon"],

  // If true, automatically marks account FREE once a player's selected timer expires.
  // If false (recommended), keeps them shown with an "Expired" warning so friends can nudge/take over.
  autoReleaseOnExpire: false,

  // Maximum history entries kept
  maxHistory: 40,

  // Optional: Discord webhook URL to announce check-ins, logouts, and nudges.
  // Note: Only use this on a private link shared among your friends.
  discordWebhookUrl: "",

  // Firebase Realtime Database config for LIVE sync across all devices.
  // Leave databaseURL empty "" to run in Local Demo Mode (syncs across browser tabs).
  firebase: {
    apiKey: "AIzaSyAGxd_HHyN7Cf3hbdVGU5a-3ZYLfMzlSRQ",
    authDomain: "squadslot.firebaseapp.com",
    databaseURL: "https://squadslot-default-rtdb.asia-southeast1.firebasedatabase.app",
    projectId: "squadslot",
    storageBucket: "squadslot.firebasestorage.app",
    messagingSenderId: "494683916550",
    appId: "1:494683916550:web:ce5af2e603cbbf4093b687"
  },

  // Database root path (change if running multiple squads on one Firebase project)
  dbPath: "squadslot/main"
};
