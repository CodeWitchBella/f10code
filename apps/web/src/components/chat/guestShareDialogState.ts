import { createThreadDialog } from "./threadOverlayRetention";

export const guestShareDialog = createThreadDialog("guest-share:dialog-thread", {
  // It has the only copy of a new link, and opens from the sidebar for threads not on screen.
  outlivesView: true,
});
export const openGuestShareDialog = guestShareDialog.open;
