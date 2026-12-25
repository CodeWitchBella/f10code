import { useGT } from "gt-react-native";

import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { showPageAnyway } from "../../lib/pageSealing";

/** Stands in for a VM thread's page this WebView can't hold to its network limits, until a tap. */
export function UnsealedPageCard(props: { readonly pageId: string }) {
  const gt = useGT();
  return (
    <EmptyState
      title={gt`This page could send what it contains to other sites`}
      detail={gt`This device's Android System WebView can't fully block a page's network access. Version 152 and later can.`}
      action={<Button label={gt`Show anyway`} onPress={() => showPageAnyway(props.pageId)} />}
    />
  );
}
