/**
 * How to show an `html_render` page. Only the thread, which the host keeps, says whether the page
 * came out of a VM: what the agent says about its page is the guest's word. A thread that can't be
 * read counts as a VM thread for the question, but gets no network.
 */
export function pageSealing(input: {
  /** This WebView can't hold a page to its network limits. */
  readonly holdsPagesBack: boolean;
  readonly thread: { readonly isolation?: "vm" | undefined } | null;
  /** The reader asked for this page anyway. */
  readonly shown: boolean;
}): { readonly heldBack: boolean; readonly vmPage: boolean } {
  const vmPage = input.thread?.isolation === "vm";
  return {
    heldBack: input.holdsPagesBack && !input.shown && (vmPage || input.thread === null),
    vmPage,
  };
}
