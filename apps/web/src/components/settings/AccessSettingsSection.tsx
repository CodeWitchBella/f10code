import { useAtomValue } from "@effect/atom-react";
import {
  type AccessEnvironment,
  permissionRows,
  permissionsSummary,
} from "@t3tools/client-runtime/access-matrix";
import { matrixState, matrixStateLabel } from "@t3tools/client-runtime/environment-matrix";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { textDirection } from "../../textDirection";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { accessEnvironmentsAtom } from "./accessEnvironments";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export const ACCESS_SETTINGS_SECTION_ID = "access-settings";

/** What this client may do on each environment. */
export function AccessSettingsSection() {
  const gt = useGT();
  const m = useMessages();
  const environments = useAtomValue(accessEnvironmentsAtom);
  const [showsPermissions, setShowsPermissions] = useState(false);
  const summary = permissionsSummary(environments);
  if (environments.length === 0) return null;
  return (
    <>
      <SettingsSection id={ACCESS_SETTINGS_SECTION_ID} title={gt`Settings`}>
        <SettingsRow
          title={gt`Your permissions`}
          description={summary === null ? gt`Checking…` : m(summary)}
          control={
            <Button size="sm" variant="outline" onClick={() => setShowsPermissions(true)}>
              <T>Show</T>
            </Button>
          }
        />
      </SettingsSection>
      <Dialog open={showsPermissions} onOpenChange={setShowsPermissions}>
        <DialogPopup className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{gt`Your permissions`}</DialogTitle>
            <DialogDescription>{gt`What this client may do on each environment.`}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Permissions environments={environments} />
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}

function Permissions({
  environments,
}: {
  readonly environments: ReadonlyArray<AccessEnvironment>;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <Table aria-label={gt`Your permissions`}>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{gt`Permission`}</TableHead>
          {environments.map(({ environmentId, label }) => (
            <TableHead key={environmentId} scope="col">
              <span dir={textDirection(label)}>{label}</span>
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {permissionRows(environments, m).map((row) => (
          <TableRow key={row.key}>
            <TableCell>{row.name}</TableCell>
            {environments.map((environment) => (
              <TableCell key={environment.environmentId}>
                {m(matrixStateLabel(matrixState(row, environment)))}
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
