import { useEffect, useState } from "react";
import { userCan } from "@/utils/permissions";
import { Navigate } from "react-router-dom";
import { FullScreenLoader } from "../Preloader";
import validateSessionTokenForUser from "@/utils/session";
import paths from "@/utils/paths";
import { AUTH_TIMESTAMP, AUTH_TOKEN, AUTH_USER } from "@/utils/constants";
import { userFromStorage } from "@/utils/request";
import System from "@/models/system";
import UserMenu from "../UserMenu";
import { KeyboardShortcutWrapper } from "@/utils/keyboardShortcuts";
import { MultiUserModeContext } from "@/hooks/useMultiUserMode";

// Used only for Multi-user mode only as we permission specific pages based on auth role.
// When in single user mode we just bypass any authchecks.
function useIsAuthenticated() {
  const [accessFailure, setAccessFailure] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [isAuthd, setIsAuthed] = useState(null);
  const [shouldRedirectToOnboarding, setShouldRedirectToOnboarding] =
    useState(false);
  const [multiUserMode, setMultiUserMode] = useState(false);

  useEffect(() => {
    const validateSession = async () => {
      const onboardingComplete = import.meta.env.VITE_NIMI_PERSONAL_APP || await System.isOnboardingComplete();
      const settings = await System.keys();
      if (!settings) { setAccessFailure(true); return; }
      const { MultiUserMode, RequiresAuth } = settings;
      setMultiUserMode(!!MultiUserMode);

      // Check for the onboarding redirect condition
      if (!import.meta.env.VITE_NIMI_PERSONAL_APP && onboardingComplete === false) {
        setShouldRedirectToOnboarding(true);
        setIsAuthed(true);
        return;
      }

      // Single User mode without password - no auth required
      if (!MultiUserMode && !RequiresAuth) {
        setIsAuthed(true);
        return;
      }

      // Single User password mode check
      if (!MultiUserMode && RequiresAuth) {
        const localAuthToken = localStorage.getItem(AUTH_TOKEN);
        if (!localAuthToken) {
          setIsAuthed(false);
          return;
        }

        const isValid = await validateSessionTokenForUser();
        setIsAuthed(isValid);
        return;
      }

      // Multi-user mode checks
      const localUser = localStorage.getItem(AUTH_USER);
      const localAuthToken = localStorage.getItem(AUTH_TOKEN);
      if (!localUser || !localAuthToken) {
        setIsAuthed(false);
        return;
      }

      const isValid = await validateSessionTokenForUser();
      if (!isValid) {
        localStorage.removeItem(AUTH_USER);
        localStorage.removeItem(AUTH_TOKEN);
        localStorage.removeItem(AUTH_TIMESTAMP);
        setIsAuthed(false);
        return;
      }

      setIsAuthed(true);
    };
    void validateSession().catch(() => setAccessFailure(true));
  }, [attempt]);

  const zh = navigator.language.toLowerCase().startsWith("zh");
  const retry = () => { setAccessFailure(false); setAttempt(value => value + 1); };
  const unavailable = accessFailure && <div role="alert" className="anythingllm-status">
    <p>{zh ? "暂时无法读取工作区的访问设置。请确认主电脑上的 AnythingLLM 正在运行。" : "Could not read workspace access settings. Check that AnythingLLM is running on your primary PC."}</p>
    <button type="button" onClick={retry}>{zh ? "重试" : "Retry"}</button>
  </div>;
  return { isAuthd, shouldRedirectToOnboarding, multiUserMode, unavailable };
}

// Allows only admin to access the route and if in single user mode,
// allows all users to access the route
export function AdminRoute({ Component, hideUserMenu = false }) {
  const { isAuthd, shouldRedirectToOnboarding, multiUserMode, unavailable } =
    useIsAuthenticated();
  if (unavailable) return unavailable;
  if (isAuthd === null) return <FullScreenLoader />;

  if (shouldRedirectToOnboarding) {
    return <Navigate to={paths.onboarding.home()} />;
  }

  const user = userFromStorage();
  return isAuthd && (user?.role === "admin" || !multiUserMode) ? (
    hideUserMenu ? (
      <MultiUserModeContext.Provider value={multiUserMode}>
        <KeyboardShortcutWrapper>
          <Component />
        </KeyboardShortcutWrapper>
      </MultiUserModeContext.Provider>
    ) : (
      <MultiUserModeContext.Provider value={multiUserMode}>
        <KeyboardShortcutWrapper>
          <UserMenu>
            <Component />
          </UserMenu>
        </KeyboardShortcutWrapper>
      </MultiUserModeContext.Provider>
    )
  ) : (
    <Navigate to={paths.home()} />
  );
}

// Allows users who hold the permission (any one of them, when given a list)
// to access the route. If in single user mode, allows all users to access the route
export function PermissionRoute({
  Component,
  permission,
  hideUserMenu = false,
}) {
  const { isAuthd, shouldRedirectToOnboarding, multiUserMode, unavailable } =
    useIsAuthenticated();
  if (unavailable) return unavailable;
  if (isAuthd === null) return <FullScreenLoader />;

  if (shouldRedirectToOnboarding) {
    return <Navigate to={paths.onboarding.home()} />;
  }

  const user = userFromStorage();
  const allowed = userCan(user, ...[permission].flat());
  return isAuthd && (allowed || !multiUserMode) ? (
    <MultiUserModeContext.Provider value={multiUserMode}>
      <KeyboardShortcutWrapper>
        {hideUserMenu ? (
          <Component />
        ) : (
          <UserMenu>
            <Component />
          </UserMenu>
        )}
      </KeyboardShortcutWrapper>
    </MultiUserModeContext.Provider>
  ) : (
    <Navigate to={paths.home()} />
  );
}

// Allows access only in single user mode — redirects to home in multi-user mode
export function SingleUserRoute({ Component }) {
  const { isAuthd, shouldRedirectToOnboarding, multiUserMode, unavailable } =
    useIsAuthenticated();
  if (unavailable) return unavailable;
  if (isAuthd === null) return <FullScreenLoader />;

  if (shouldRedirectToOnboarding) {
    return <Navigate to={paths.onboarding.home()} />;
  }

  return isAuthd && !multiUserMode ? (
    <MultiUserModeContext.Provider value={multiUserMode}>
      <KeyboardShortcutWrapper>
        <Component />
      </KeyboardShortcutWrapper>
    </MultiUserModeContext.Provider>
  ) : (
    <Navigate to={paths.home()} />
  );
}

export default function PrivateRoute({ Component }) {
  const { isAuthd, shouldRedirectToOnboarding, multiUserMode, unavailable } =
    useIsAuthenticated();
  if (unavailable) return unavailable;
  if (isAuthd === null) return <FullScreenLoader />;

  if (shouldRedirectToOnboarding) {
    return <Navigate to="/onboarding" />;
  }

  return isAuthd ? (
    <MultiUserModeContext.Provider value={multiUserMode}>
      <KeyboardShortcutWrapper>
        <UserMenu>
          <Component />
        </UserMenu>
      </KeyboardShortcutWrapper>
    </MultiUserModeContext.Provider>
  ) : (
    <Navigate to={paths.login(true)} />
  );
}
