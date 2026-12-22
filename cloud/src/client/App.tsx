import { useEffect } from "preact/hooks";
import { Account } from "./Account";
import { AlbumScreen, AlbumsScreen } from "./AlbumScreens";
import { Bin } from "./Bin";
import { Browser } from "./Browser";
import { Login, Register } from "./AuthScreens";
import { MapScreen } from "./MapScreen";
import { MergeReview } from "./MergeReview";
import { UndoNotice } from "./merge";
import { PeopleScreen, PersonScreen } from "./PeopleScreen";
import { loadSession, needsBootstrap, session } from "./session";
import { navigate, returnPath, signInUrl, useLocation } from "./router";
import { Tv } from "./Tv";
import { SmartEdit, SmartIndex, SmartNew, SmartPage, SmartTeach } from "./SmartScreens";
import { StatusScreen } from "./StatusScreen";
import { useStore } from "./store";
import type { User } from "../shared/types";

export function App() {
  const { user, ready, error } = useStore(session);
  const { path, search } = useLocation();
  const publicPath = path === "/login" || path === "/register";

  useEffect(() => {
    void loadSession();
  }, []);

  useEffect(() => {
    if (!ready) return;
    if (user && publicPath) navigate(returnPath(search), true);
    else if (!user && !error && !publicPath) {
      void needsBootstrap().then((b) => navigate(signInUrl(b ? "/register" : "/login", path + search), true));
    }
  }, [ready, user, error, publicPath, path, search]);

  if (!ready) return <div class="center">Loading...</div>;
  if (error) {
    return (
      <div class="center">
        <p class="error">{error}</p>
        <button class="btn" onClick={() => void loadSession()}>
          Retry
        </button>
      </div>
    );
  }
  if (path === "/register") return <Register search={search} />;
  if (path === "/login") return <Login search={search} />;
  if (!user) return <div class="center">Loading...</div>;
  return (
    <>
      <Screen user={user} path={path} search={search} />
      <UndoNotice />
    </>
  );
}

function Screen({ user, path, search }: { user: User; path: string; search: string }) {
  if (path === "/account") return <Account user={user} search={search} />;
  if (path === "/tv") return <Tv user={user} search={search} />;
  if (path === "/map") return <MapScreen user={user} />;
  if (path === "/people") return <PeopleScreen user={user} />;
  if (path === "/people/review") return <MergeReview user={user} />;
  const person = /^\/people\/(\d+)$/.exec(path);
  if (person) return <PersonScreen key={person[1]} user={user} id={Number(person[1])} />;
  if (path === "/albums") return <AlbumsScreen user={user} />;
  const album = /^\/albums\/(\d+)$/.exec(path);
  if (album) return <AlbumScreen key={album[1]} user={user} id={Number(album[1])} />;
  if (path === "/smart") return <SmartIndex user={user} />;
  if (path === "/smart/new") return <SmartNew user={user} />;
  const smart = /^\/smart\/(\d+)(?:\/(teach|edit))?$/.exec(path);
  if (smart) {
    const Smart = smart[2] === "teach" ? SmartTeach : smart[2] === "edit" ? SmartEdit : SmartPage;
    return <Smart key={path} user={user} id={Number(smart[1])} />;
  }
  if (path === "/status") return <StatusScreen user={user} />;
  if (path === "/trash") return <Bin user={user} />;
  return <Browser user={user} base="/" facesDefault={false} title="Photos" />;
}
