import Button from "../../components/Button";
import TitleBar from "../../components/TitleBar";
import {
  Avatar,
  Button as UIButton,
  Card,
  Dialog,
  EmptyState,
  Select,
  Splitter,
  SplitterPanel,
  dialogInputClass,
} from "../../components/ui";
import { useEffect, useState, Fragment } from "react";
import { useAtom, useAtomValue } from "jotai";
import {
  currentWorkspaceAtom,
  workspacesAtom,
} from "../../../common/state/workspace";
import { faFolder } from "@fortawesome/free-solid-svg-icons/faFolder";
import { faFolderOpen } from "@fortawesome/free-solid-svg-icons/faFolderOpen";
import { faPlus } from "@fortawesome/free-solid-svg-icons/faPlus";
import { faArrowUpRightFromSquare } from "@fortawesome/free-solid-svg-icons/faArrowUpRightFromSquare";
import { faNetworkWired } from "@fortawesome/free-solid-svg-icons/faNetworkWired";
import { faLinkSlash } from "@fortawesome/free-solid-svg-icons/faLinkSlash";
import { faPen } from "@fortawesome/free-solid-svg-icons/faPen";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { ipc } from "../ipc";
import {
  accountDisplayName,
  currentUserAtom,
  usersAtom,
} from "../../../common/state/auth";
import {
  dashboardNewWorkspaceFolderAtom,
  dashboardOrgsAtom,
  dashboardReposAtom,
} from "../../../common/state/dashboard";
import ManageAccountsDialog from "../../components/ManageAccountsDialog";

// Sentinel option values in the account select; daemon IDs are nanoids, so
// these can't collide with one.
const MANAGE_VALUE = "__manage__";
const SEPARATOR_VALUE = "__separator__";

export default function Dashboard(): React.ReactElement {
  const users = useAtomValue(usersAtom);
  const [currentUser, setCurrentUser] = useAtom(currentUserAtom);
  const orgs = useAtomValue(dashboardOrgsAtom);
  const repos = useAtomValue(dashboardReposAtom);
  const workspaces = useAtomValue(workspacesAtom);
  const currentWorkspace = useAtomValue(currentWorkspaceAtom);
  const [dashboardNewWorkspaceFolder, setDashboardNewWorkspaceFolder] = useAtom(
    dashboardNewWorkspaceFolderAtom,
  );

  const [currentOrgId, setCurrentOrgId] = useState<string | null>(
    currentWorkspace?.orgId || null,
  );

  const [isCreateWorkspaceDialogVisible, setIsCreateWorkspaceDialogVisible] =
    useState(false);
  const [workspaceFormRepoId, setWorkspaceFormRepoId] = useState<string | null>(
    null,
  );
  const [workspaceNameInput, setWorkspaceNameInput] = useState("");
  const [workspacePathInput, setWorkspacePathInput] = useState("");
  const selectedWorkspaceRepo = workspaceFormRepoId
    ? repos.find((repo) => repo.id === workspaceFormRepoId)
    : null;
  const isWorkspaceFormInvalid =
    workspaceNameInput.trim() === "" || workspacePathInput.trim() === "";

  const resetWorkspaceForm = () => {
    setWorkspaceFormRepoId(null);
    setWorkspaceNameInput("");
    setWorkspacePathInput("");
    setDashboardNewWorkspaceFolder("");
  };

  const [unlinkTarget, setUnlinkTarget] = useState<{
    id: string;
    name: string;
  } | null>(null);

  const [renameTarget, setRenameTarget] = useState<{
    id: string;
    name: string;
  } | null>(null);
  const [renameInput, setRenameInput] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [isRenaming, setIsRenaming] = useState(false);
  const trimmedRename = renameInput.trim();
  const isRenameInvalid =
    trimmedRename === "" ||
    trimmedRename.length > 100 ||
    trimmedRename === renameTarget?.name;

  const openRenameDialog = (ws: { id: string; name: string }) => {
    setRenameTarget(ws);
    setRenameInput(ws.name);
    setRenameError(null);
    setIsRenaming(false);
  };

  const hideRenameDialog = () => {
    setRenameTarget(null);
    setRenameError(null);
    setIsRenaming(false);
  };

  const handleRenameWorkspace = () => {
    if (!renameTarget || isRenameInvalid) return;
    setIsRenaming(true);
    setRenameError(null);
    ipc.sendMessage("workspace:rename", {
      workspaceId: renameTarget.id,
      name: trimmedRename,
    });
  };

  useEffect(() => {
    const unsubSuccess = ipc.on("workspace:rename:success", () => {
      hideRenameDialog();
    });
    const unsubError = ipc.on("workspace:rename:error", (data) => {
      setIsRenaming(false);
      setRenameError(data.message);
    });
    return () => {
      unsubSuccess();
      unsubError();
    };
  }, []);

  const [isManageAccountsVisible, setIsManageAccountsVisible] = useState(false);

  const handleUnlinkWorkspace = () => {
    if (!unlinkTarget) return;
    ipc.sendMessage("workspace:unlink", { workspaceId: unlinkTarget.id });
    setUnlinkTarget(null);
  };

  const openCreateWorkspaceDialog = (repoId: string) => {
    setWorkspaceFormRepoId(repoId);
    setIsCreateWorkspaceDialogVisible(true);
  };

  const hideCreateWorkspaceDialog = () => {
    setIsCreateWorkspaceDialogVisible(false);
    resetWorkspaceForm();
  };

  const handleBrowseWorkspacePath = async () => {
    ipc.sendMessage("dashboard:select-workspace-folder", null);
  };

  const handleCreateWorkspace = () => {
    if (!workspaceFormRepoId) {
      hideCreateWorkspaceDialog();
      return;
    }

    ipc.sendMessage("workspace:create", {
      repoId: workspaceFormRepoId,
      name: workspaceNameInput,
      path: workspacePathInput,
      defaultBranchName: "main",
    });

    hideCreateWorkspaceDialog();
  };

  useEffect(() => {
    setWorkspacePathInput(dashboardNewWorkspaceFolder);
  }, [dashboardNewWorkspaceFolder]);

  useEffect(() => {
    if (users && users.length > 0 && !currentUser) {
      setCurrentUser(users[0]);
    }
  }, [users]);

  useEffect(() => {
    if (currentUser && orgs.length > 0 && !currentOrgId) {
      setCurrentOrgId(orgs[0].id);
    }
  }, [currentUser, orgs, currentOrgId]);

  useEffect(() => {
    ipc.sendMessage("dashboard:refresh", {
      daemonId: currentUser?.daemonId || null,
      orgId: currentOrgId,
    });
  }, [currentUser, currentOrgId]);

  return (
    <div className="flex h-screen flex-col bg-[var(--color-bg-primary)] text-[var(--color-text-primary)]">
      <TitleBar
        left={<span className="text-sm font-semibold">Checkpoint</span>}
      />
      {/*
        Fill whatever the titlebar leaves rather than subtracting its height
        from 100vh: its border makes it 41px, not 40px, and the desktop app has
        no preflight, so this needs box-border to keep p-6 inside the flex item.
      */}
      <div className="box-border grid min-h-0 flex-1 grid-rows-[3rem_minmax(0,1fr)] gap-4 p-6">
        <div className="flex items-center gap-2">
          {currentUser?.details && (
            <Avatar
              src={currentUser.details.image}
              name={currentUser.details.name}
              email={currentUser.details.email}
              size="md"
              className="mr-[0.5rem] shrink-0"
            />
          )}
          <div className="flex flex-col gap-1">
            <span className="text-xs font-medium uppercase tracking-wide text-[var(--color-text-muted)]">
              Accounts
            </span>
            <Select<string>
              aria-label="Account"
              className="max-w-[20rem]"
              value={currentUser?.daemonId ?? null}
              options={[
                ...(users ?? []).map((user) => ({
                  label: accountDisplayName(user),
                  value: user.daemonId,
                })),
                // Native selects have no divider; a disabled rule stands in.
                { label: "────────", value: SEPARATOR_VALUE, disabled: true },
                { label: "Manage...", value: MANAGE_VALUE },
              ]}
              placeholder="Select an account"
              onChange={(value) => {
                if (value === MANAGE_VALUE) {
                  // The select stays on the active account: its value is
                  // driven by currentUser, which this doesn't change.
                  setIsManageAccountsVisible(true);
                  return;
                }
                const selectedUser = users?.find(
                  (user) => user.daemonId === value,
                );
                if (selectedUser) {
                  setCurrentUser(selectedUser);
                }
              }}
            />
          </div>
          <div className="self-stretch w-[2rem] flex justify-center">
            <div className="w-[0.125rem] h-[60%] m-auto bg-[var(--color-border-default)] rounded-full" />
          </div>
          <div className="flex flex-col gap-1">
            <span className="text-xs font-medium uppercase tracking-wide text-[var(--color-text-muted)]">
              Orgs
            </span>
            <Select<string>
              aria-label="Organization"
              className="max-w-[20rem]"
              value={currentOrgId}
              options={orgs.map((org) => ({ label: org.name, value: org.id }))}
              onChange={(value) => {
                setCurrentOrgId(value);
              }}
              placeholder="Select an Organization"
            />
          </div>
        </div>
        <div className="row-span-1 min-h-0">
          <Splitter layout="horizontal" className="w-full h-full">
            <SplitterPanel
              size={40}
              minSize={20}
              className="box-border flex min-h-0 flex-col rounded-lg pr-5 mr-1"
            >
              <div className="grid h-full w-full grid-rows-[2.5rem_minmax(0,1fr)]">
                <div className="flex items-center p-2">
                  <span className="text-sm font-semibold text-[var(--color-text-primary)]">
                    Repositories
                  </span>
                  <Button
                    label={<FontAwesomeIcon icon={faPlus} />}
                    tooltip="Create new repository..."
                    className="ml-[1rem] text-[0.8em] p-[0.25rem]"
                  />
                </div>
                <div className="box-border h-full space-y-2 overflow-y-auto p-2">
                  {repos.map((repo) => (
                    <Fragment key={repo.id}>
                      <Card
                        padding={false}
                        className="grid grid-cols-[1.75rem_minmax(0,1fr)_3rem] items-center p-3"
                      >
                        <div className="col-span-1 text-[var(--color-text-secondary)]">
                          <FontAwesomeIcon icon={faNetworkWired} />
                        </div>
                        <div
                          className="col-span-1 overflow-hidden text-ellipsis whitespace-nowrap text-[var(--color-text-primary)]"
                          title={repo.name}
                        >
                          {repo.name}
                        </div>
                        <div className="col-span-1">
                          <Button
                            label={<FontAwesomeIcon icon={faPlus} />}
                            tooltip="Create new workspace..."
                            className="ml-[1rem] text-[0.8em] p-[0.25rem]"
                            onClick={() => openCreateWorkspaceDialog(repo.id)}
                          />
                        </div>
                      </Card>
                      {workspaces
                        ?.filter((ws) => ws.repoId === repo.id)
                        .map((ws) => (
                          <div
                            key={ws.id}
                            className="ml-9 grid grid-cols-[1.75rem_minmax(0,1fr)_8rem] items-center rounded-lg border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] p-3"
                          >
                            <div className="col-span-1">
                              <FontAwesomeIcon
                                icon={
                                  ws.id === currentWorkspace?.id
                                    ? faFolderOpen
                                    : faFolder
                                }
                                style={{
                                  color:
                                    ws.id === currentWorkspace?.id
                                      ? "var(--color-files)"
                                      : "var(--color-text-secondary)",
                                }}
                              />
                            </div>
                            <div className="grid grid-flow-row auto-rows col-span-1 min-w-0">
                              <div
                                className="text-[0.9em] overflow-hidden text-ellipsis whitespace-nowrap text-[var(--color-text-primary)]"
                                title={ws.name}
                              >
                                {ws.name}
                              </div>
                              <div
                                className="text-[0.6em] overflow-hidden text-ellipsis whitespace-nowrap text-[var(--color-text-muted)]"
                                title={ws.localPath}
                              >
                                {ws.localPath}
                              </div>
                            </div>
                            <div className="col-span-1 flex gap-1 justify-end">
                              <Button
                                label={
                                  <FontAwesomeIcon
                                    icon={faArrowUpRightFromSquare}
                                  />
                                }
                                tooltip="Open workspace"
                                className="text-[0.8em] p-[0.25rem]"
                                onClick={() => {
                                  ipc.sendMessage("workspace:select", {
                                    id: ws.id,
                                  });
                                }}
                              />
                              <Button
                                label={<FontAwesomeIcon icon={faPen} />}
                                tooltip="Rename workspace"
                                className="text-[0.8em] p-[0.25rem]"
                                onClick={() =>
                                  openRenameDialog({ id: ws.id, name: ws.name })
                                }
                              />
                              <Button
                                label={<FontAwesomeIcon icon={faLinkSlash} />}
                                tooltip="Unlink workspace"
                                className="text-[0.8em] p-[0.25rem]"
                                onClick={() => {
                                  setUnlinkTarget({
                                    id: ws.id,
                                    name: ws.name,
                                  });
                                }}
                              />
                            </div>
                          </div>
                        ))}
                    </Fragment>
                  ))}
                </div>
              </div>
            </SplitterPanel>
            <SplitterPanel
              size={60}
              minSize={30}
              className="box-border flex min-h-0 flex-col rounded-lg pl-5 ml-1"
              style={{ zIndex: 1 }}
            >
              <div className="grid h-full w-full grid-rows-[2.5rem_minmax(0,1fr)]">
                <div className="flex items-center p-2">
                  <span className="text-sm font-semibold text-[var(--color-text-primary)]">
                    Repository / Workspace Details
                  </span>
                </div>
                <div className="flex h-full items-center justify-center">
                  <EmptyState
                    icon={
                      <FontAwesomeIcon
                        icon={faFolderOpen}
                        className="text-3xl"
                      />
                    }
                    title="Nothing selected"
                    description="Select a repository or workspace on the left to see its details here."
                  />
                </div>
              </div>
            </SplitterPanel>
          </Splitter>
        </div>
      </div>
      <Dialog
        header="Create Workspace"
        visible={isCreateWorkspaceDialogVisible}
        style={{ width: "32rem" }}
        onHide={hideCreateWorkspaceDialog}
        footer={
          <div className="flex w-full justify-end gap-2">
            <UIButton
              type="button"
              variant="secondary"
              onClick={hideCreateWorkspaceDialog}
            >
              Cancel
            </UIButton>
            <UIButton
              type="button"
              onClick={handleCreateWorkspace}
              disabled={isWorkspaceFormInvalid}
            >
              Create Workspace
            </UIButton>
          </div>
        }
      >
        <div className="flex flex-col gap-5">
          {selectedWorkspaceRepo && (
            <div className="flex items-center gap-2 rounded-md border border-[var(--color-border-muted)] bg-[var(--color-bg-surface)] px-3 py-2 text-xs">
              <FontAwesomeIcon
                icon={faNetworkWired}
                className="text-[var(--color-text-muted)]"
              />
              <span className="text-[var(--color-text-secondary)]">
                Repository
              </span>
              <span className="font-medium text-[var(--color-text-primary)]">
                {currentOrgId !== null
                  ? orgs.find((o) => o.id === currentOrgId)?.name + " / "
                  : ""}
                {selectedWorkspaceRepo.name}
              </span>
            </div>
          )}
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-[var(--color-text-primary)]">
              Workspace Name
            </span>
            <input
              type="text"
              className={dialogInputClass}
              value={workspaceNameInput}
              onChange={(e) => setWorkspaceNameInput(e.target.value)}
              placeholder="My Workspace"
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-[var(--color-text-primary)]">
              Workspace Path
            </span>
            <div className="flex gap-2">
              <input
                type="text"
                className={`min-w-0 flex-1 ${dialogInputClass}`}
                value={workspacePathInput}
                onChange={(e) => setWorkspacePathInput(e.target.value)}
                placeholder="C:\\Projects\\MyWorkspace"
              />
              <UIButton
                type="button"
                variant="secondary"
                onClick={handleBrowseWorkspacePath}
              >
                Browse
              </UIButton>
            </div>
          </label>
        </div>
      </Dialog>
      <Dialog
        header="Unlink Workspace"
        visible={unlinkTarget !== null}
        style={{ width: "28rem" }}
        onHide={() => setUnlinkTarget(null)}
        footer={
          <div className="flex w-full justify-end gap-2">
            <UIButton
              type="button"
              variant="secondary"
              onClick={() => setUnlinkTarget(null)}
            >
              Cancel
            </UIButton>
            <UIButton
              type="button"
              variant="danger"
              onClick={handleUnlinkWorkspace}
            >
              Unlink
            </UIButton>
          </div>
        }
      >
        <p className="m-0 text-[0.9em] text-[var(--color-text-secondary)]">
          Are you sure you want to unlink{" "}
          <strong className="text-[var(--color-text-primary)]">
            {unlinkTarget?.name}
          </strong>
          ? The workspace directory will not be deleted, but Checkpoint will
          stop tracking changes.
        </p>
      </Dialog>
      <Dialog
        header="Rename Workspace"
        visible={renameTarget !== null}
        style={{ width: "28rem" }}
        onHide={hideRenameDialog}
        footer={
          <div className="flex w-full justify-end gap-2">
            <UIButton
              type="button"
              variant="secondary"
              onClick={hideRenameDialog}
            >
              Cancel
            </UIButton>
            <UIButton
              type="button"
              onClick={handleRenameWorkspace}
              disabled={isRenameInvalid || isRenaming}
            >
              {isRenaming ? "Renaming..." : "Rename"}
            </UIButton>
          </div>
        }
      >
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            handleRenameWorkspace();
          }}
        >
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-[var(--color-text-primary)]">
              Workspace Name
            </span>
            <input
              type="text"
              className={dialogInputClass}
              value={renameInput}
              maxLength={100}
              autoFocus
              onChange={(e) => {
                setRenameInput(e.target.value);
                setRenameError(null);
              }}
            />
          </label>
          {renameError && (
            <p className="m-0 text-[0.85em] text-[var(--color-danger)]">
              {renameError}
            </p>
          )}
        </form>
      </Dialog>
      <ManageAccountsDialog
        visible={isManageAccountsVisible}
        onHide={() => setIsManageAccountsVisible(false)}
      />
    </div>
  );
}
