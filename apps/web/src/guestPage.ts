/** On the page a guest link opens, which shows one shared thread and starts none of the app. */
export function isGuestPage(): boolean {
  return /^\/guest\/?$/.test(window.location.pathname);
}
