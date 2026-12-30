import { OFFERS_WRAPPED } from "@t3tools/shared/distribution";
import { createFileRoute, redirect } from "@tanstack/react-router";

import { WrappedPage } from "../components/wrapped/WrappedPage";
import { markWrappedOpened } from "../state/wrappedNotice";

export const Route = createFileRoute("/wrapped")({
  beforeLoad: () => {
    if (!OFFERS_WRAPPED) throw redirect({ to: "/", replace: true });
  },
  onEnter: markWrappedOpened,
  component: WrappedPage,
});
