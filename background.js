// BACKGROUND SERVICE WORKER
// Its only job: when the toolbar icon is clicked, open the side panel.
// (The original project also relayed messages through here; we skip that
// because the side panel can talk to the page directly - see sidepanel.js.)
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((err) => console.error("[Tabulate] setPanelBehavior failed", err));
