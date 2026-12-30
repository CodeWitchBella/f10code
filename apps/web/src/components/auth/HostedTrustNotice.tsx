import { T, Var } from "gt-react";

import { HOSTED_APP_CHANNEL } from "../../branding";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";

/** The hosted app's one weakness against the other clients: its code comes from us on every load. */
export function HostedTrustNotice({ className }: { readonly className?: string }) {
  if (HOSTED_APP_CHANNEL === null) return null;
  return (
    <Alert variant="warning" className={className}>
      <AlertTitle>
        <T>You trust this website with your computer</T>
      </AlertTitle>
      <AlertDescription>
        <T>
          The connection is end-to-end encrypted, but this page's code comes from{" "}
          <Var>{window.location.host}</Var> each time you open it. Whoever controls that site could
          change the code and act as this device: read your threads and run commands. The desktop
          app doesn't have this risk.
        </T>
      </AlertDescription>
    </Alert>
  );
}
