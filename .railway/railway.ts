import { defineRailway, github, project, service } from "railway/iac";
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
export const partial = "biotrack-api";
export default defineRailway(() => {
  const biotrackApi = service("biotrack-api", {
    source: github("goforgoldipo/biotrack-api", { branch: "main", checkSuites: false }),
    build: { buildEnvironment: "V3", builder: "NIXPACKS" },
    start: "node server.js",
    replicas: { "us-east4-eqdc4a": 1 },
  });

  return project("selfless-balance", {
    variables: { managed: false },
    resources: [biotrackApi],
  });
});
