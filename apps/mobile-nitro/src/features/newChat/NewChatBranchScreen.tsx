import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { VcsListRefsResult, VcsRef } from "@t3tools/contracts/git";
import { sanitizeNewRefName } from "@t3tools/shared/git";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useEffect, useMemo, useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { formatQueryError } from "../../state/forge.ts";
import {
  draftPullRequestReference,
  type NewChatDraft,
  newChatDraftAtom,
  updateNewChat,
} from "../../state/newChat.ts";
import { useRefreshVmBranches, vcsEnvironment } from "../../state/vcs.ts";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { useNewChatContext } from "./newChatContext.ts";

const PAGE_SIZE = 100;
const FIRST_PAGE: ReadonlyArray<number | undefined> = [undefined];
const NO_PAGES = Atom.make<ReadonlyArray<AsyncResult.AsyncResult<VcsListRefsResult, unknown>>>([]);

/** Each page of the remote's branches matching `query`; a new query starts again from the first. */
function useBranchPages(project: EnvironmentProject | null, query: string) {
  const [pagination, setPagination] = useState<{
    readonly query: string;
    readonly cursors: ReadonlyArray<number | undefined>;
  }>({ query, cursors: FIRST_PAGE });
  const cursors = pagination.query === query ? pagination.cursors : FIRST_PAGE;
  const pagesAtom = useMemo(
    () =>
      project === null || project.workspaceRoot === ""
        ? NO_PAGES
        : Atom.make((get) =>
            cursors.map((cursor) =>
              get(
                vcsEnvironment.listRefs({
                  environmentId: project.environmentId,
                  input: {
                    cwd: project.workspaceRoot,
                    refKind: "vm",
                    limit: PAGE_SIZE,
                    ...(query.length > 0 ? { query } : {}),
                    ...(cursor === undefined ? {} : { cursor }),
                  },
                }),
              ),
            ),
          ),
    [cursors, project, query],
  );
  const results = useAtomValue(pagesAtom);
  const pages = results.flatMap((result) => {
    const page = AsyncResult.getOrElse(result, () => null);
    return page === null ? [] : [page];
  });
  const refs = new Map<string, VcsRef>();
  for (const page of pages) for (const ref of page.refs) refs.set(ref.name, ref);
  const failed = results.find((result) => result._tag === "Failure");
  const nextCursor = pages.length === results.length ? (pages.at(-1)?.nextCursor ?? null) : null;
  return {
    branches: [...refs.values()],
    loading: results.length > 0 && pages.length < results.length && failed === undefined,
    error: failed?._tag === "Failure" ? formatQueryError(failed.cause) : null,
    loadMore:
      nextCursor === null
        ? null
        : () => setPagination({ query, cursors: [...cursors, nextCursor] }),
  };
}

/** Loads the next page as it scrolls into view, as apps/mobile's onEndReached does. */
function MoreRow(props: { readonly onLoad: () => void }) {
  const m = useMessages();
  // The native List mounts this cell as it nears the viewport; each page gives it a new key.
  useEffect(() => {
    props.onLoad();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- once per mounted footer, not per render
  }, []);
  return <TextButton label={m(msg("Load more"))} onPress={props.onLoad} />;
}

function BranchRow(props: {
  readonly branch: VcsRef;
  readonly subtitle: string | undefined;
  readonly selected: boolean;
  /** The rows share one card: the first and last round its corners. */
  readonly first: boolean;
  readonly last: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const row = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 11,
        paddingLeft: 15,
        paddingRight: 16,
        paddingTop: 12,
        paddingBottom: 12,
      }}
    >
      <Icon name="arrow.triangle.branch" size={17} color={theme.iconMuted} />
      <View layout={{ flex: 1 }}>
        <Text
          fontSize={16}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
          ellipsizeMode="tail"
          layout={{ height: 24 }}
        >
          {props.branch.name}
        </Text>
        {props.subtitle === undefined ? null : (
          <Text
            fontSize={12}
            color={theme.muted}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ height: 16 }}
          >
            {props.subtitle}
          </Text>
        )}
      </View>
      {props.selected ? <Icon name="checkmark" size={16} color={theme.foreground} /> : null}
    </View>
  );
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: props.last ? 12 : 0 }}>
      <View
        layout={{ overflow: "hidden" }}
        style={{
          background: theme.groupedCard,
          cornerRadius: props.first || props.last ? 24 : 0,
          maskedCorners: [
            ...(props.first ? (["topLeft", "topRight"] as const) : []),
            ...(props.last ? (["bottomLeft", "bottomRight"] as const) : []),
          ],
        }}
      >
        {props.first ? null : (
          <View layout={{ height: 1, marginLeft: 44 }} style={{ background: theme.separator }} />
        )}
        <Pressable onPress={props.onPress}>{row}</Pressable>
      </View>
    </View>
  );
}

function BranchPicker(props: { readonly draft: NewChatDraft }) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const context = useNewChatContext(props.draft);
  const { project, workspaceMode } = context;
  const worktree = workspaceMode === "worktree";
  const [query, setQuery] = useState("");
  const pages = useBranchPages(project, sanitizeNewRefName(query.trim()));
  const selected = draftPullRequestReference(props.draft) === undefined ? context.baseBranch : null;
  useRefreshVmBranches(project?.environmentId ?? null, project?.workspaceRoot ?? "");

  const select = (branch: VcsRef) => {
    dismissKeyboard();
    updateNewChat({ baseBranch: branch.name });
    navigation.goBack();
  };

  const branches = pages.branches;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{ text: worktree ? m(msg("Base branch")) : m(msg("Branch")) }}
        search={{ placeholder: m(msg("Find a branch")), onChange: setQuery, debounceMs: 150 }}
      />
      <ScrollPage lazy paddingTop={16} paddingBottom={24}>
        {branches.length === 0 ? (
          <ListMessage
            key="empty"
            icon="arrow.triangle.branch"
            title={
              pages.loading
                ? m(msg("Loading branches…"))
                : pages.error !== null
                  ? m(msg("Couldn't load branches"))
                  : query.trim().length > 0
                    ? m(msg("No matching branches"))
                    : m(msg("No branches available"))
            }
            {...(pages.error === null ? {} : { detail: pages.error })}
          />
        ) : null}
        {/* One List cell per branch, so a long ref list only mounts the rows on screen. */}
        {branches.map((branch, index) => (
          <BranchRow
            key={branch.name}
            branch={branch}
            first={index === 0}
            last={index === branches.length - 1}
            subtitle={
              branch.isDefault
                ? m(
                    msg({ context: "branch badge, the repository default branch" })`default`,
                  ).toUpperCase()
                : undefined
            }
            selected={branch.name === selected}
            onPress={() => select(branch)}
          />
        ))}
        {pages.loadMore === null ? null : (
          <MoreRow key={`more:${branches.length}`} onLoad={pages.loadMore} />
        )}
      </ScrollPage>
    </View>
  );
}

/** apps/mobile's NewTaskBranch picker: searchable, paged, the VM's branch or what its new one starts from. */
export function NewChatBranchScreen() {
  const draft = useAtomValue(newChatDraftAtom);
  return draft === null ? null : <BranchPicker draft={draft} />;
}
