/** What the user's card and the agent's answer say when a VM asks for a credential. */
import type { OrchestrationV2SecretRequestField } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpVmRequestSecretResult } from "@t3tools/contracts/orchestratorMcp";
import { SECRET_REQUEST_UNSAVED_NOTE } from "@t3tools/contracts/secretRequest";
import {
  VM_CREDENTIAL_PASSWORD_FIELD,
  VM_CREDENTIAL_USER_FIELD,
  type VmRequestedCredential,
} from "@t3tools/contracts/vm";

/**
 * Clients write the card from `vmCredential`. The label and reason are the server's own words, for
 * lists, logs and clients that don't know such a card; the guest's stay out of them.
 */
export const vmCredentialCard = (vmCredential: VmRequestedCredential) => ({
  label: `Credential for ${vmCredential.host}`,
  reason: `Code in this VM asks for a credential for ${vmCredential.host}. Everything in the VM can then use it on that host until you remove it or delete the VM. It isn't shown to the VM.`,
  vmCredential,
  ...(vmCredential.scheme === "basic" && vmCredential.name === undefined
    ? {
        fields: [
          { name: VM_CREDENTIAL_USER_FIELD, label: "User name", secret: false },
          { name: VM_CREDENTIAL_PASSWORD_FIELD, label: "Password or token" },
        ] satisfies ReadonlyArray<OrchestrationV2SecretRequestField>,
      }
    : {}),
});

export function vmCredentialAnswer(
  status: "saved" | "already-there" | "declined" | "cancelled" | "timed_out",
  { host, scheme, name }: VmRequestedCredential,
): OrchestratorMcpVmRequestSecretResult {
  const header = scheme === "header" ? name : "Authorization";
  switch (status) {
    case "saved":
      return {
        status: "given",
        note: `T3 Code now adds it to this VM's HTTPS requests to ${host}, on new connections. Make the request without credentials: T3 Code sets the ${header} header and replaces one you send. If a tool insists on a key, give it a dummy. You can't read the value; don't look for it.`,
      };
    case "already-there":
      return {
        status: "already_there",
        note: `T3 Code already adds a credential to this VM's HTTPS requests to ${host}. Make the request without credentials of your own. If ${host} refuses it, tell the user, who can change it under Credentials in this thread's VM access.`,
      };
    case "declined":
      return {
        status,
        note: SECRET_REQUEST_UNSAVED_NOTE.declined,
      };
    case "cancelled":
      return {
        status,
        note: "The card closed without an answer, because the user wrote or the turn ended. Follow what the user wrote; ask again only if it is still needed.",
      };
    case "timed_out":
      return {
        status,
        note: "No answer in time. Don't ask in chat; go on without it, and say what's blocked.",
      };
  }
}
