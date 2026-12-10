import { lazy, Suspense } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { SiteFooter } from "./components/SiteFooter";
import { SiteHeader } from "./components/SiteHeader";
import { WorkbenchPage } from "./pages/WorkbenchPage";
import { Home } from "./pages/Home";

const PreludePlayground = lazy(() =>
  import("./pages/PreludePlayground").then((module) => ({ default: module.PreludePlayground })),
);
const SandboxPlayground = lazy(() =>
  import("./pages/SandboxPlayground").then((module) => ({ default: module.SandboxPlayground })),
);
const SharedPlaygroundRoute = lazy(() =>
  import("./pages/SandboxPlayground").then((module) => ({ default: module.SharedPlaygroundRoute })),
);
const DemoGallery = lazy(() =>
  import("./pages/DemoGallery").then((module) => ({ default: module.DemoGallery })),
);
const ReadingPage = lazy(() =>
  import("./reading/ReadingPage").then((module) => ({ default: module.ReadingPage })),
);
const SnippetsPage = lazy(() =>
  import("./reading/SnippetsPage").then((module) => ({ default: module.SnippetsPage })),
);
const ReaderEmbedPage = lazy(() =>
  import("./reading/ReaderEmbedPage").then((module) => ({ default: module.ReaderEmbedPage })),
);
const DemoPipeline = lazy(() =>
  import("./pages/DemoPipeline").then((module) => ({ default: module.DemoPipeline })),
);
const StoreDemoPage = lazy(() =>
  import("./pages/StoreDemoPage").then((module) => ({ default: module.StoreDemoPage })),
);
const LogosPage = lazy(() =>
  import("./pages/LogosPage").then((module) => ({ default: module.LogosPage })),
);

export function App() {
  const location = useLocation();
  const embedded = location.pathname.startsWith("/embed/");
  return (
    <>
      {!embedded ? <SiteHeader /> : null}
      <Suspense fallback={<main className="route-loading">Loading...</main>}>
        <Routes>
          <Route element={<Home />} path="/" />
          <Route element={<PreludePlayground />} path="/custom" />
          <Route element={<SharedPlaygroundRoute />} path="/p/:snapshotId" />
          <Route element={<SandboxPlayground />} path="/sandbox/:templateId" />
          <Route element={<PreludePlayground embedded />} path="/embed/custom" />
          <Route element={<ReaderEmbedPage />} path="/embed/read" />
          <Route element={<WorkbenchPage embedded />} path="/embed/:exampleId" />
          <Route element={<WorkbenchPage />} path="/live/:exampleId" />
          <Route element={<ReadingPage />} path="/read" />
          <Route element={<SnippetsPage />} path="/read/snippets" />
          <Route element={<DemoGallery />} path="/demo" />
          <Route element={<DemoPipeline />} path="/demo/:pipelineId" />
          <Route element={<StoreDemoPage />} path="/store" />
          <Route element={<LogosPage />} path="/logos" />
          <Route element={<Navigate replace to="/" />} path="*" />
        </Routes>
      </Suspense>
      {!embedded ? <SiteFooter /> : null}
    </>
  );
}
