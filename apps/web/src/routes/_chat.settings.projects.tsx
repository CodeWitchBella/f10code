import { createFileRoute } from "@tanstack/react-router";
import { ProjectsSettings } from "../components/settings/ProjectsSettings";
import { validateProjectsSettingsSearch } from "../components/settings/ProjectSettingsPanel.logic";

export const Route = createFileRoute("/_chat/settings/projects")({
  validateSearch: validateProjectsSettingsSearch,
  component: ProjectsSettings,
});
