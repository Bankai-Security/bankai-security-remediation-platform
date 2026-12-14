import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { logout } from '../lib/api';
import { useCurrentUser } from '../lib/auth-context';
import { desktopMenu, menuCommandTarget, menuContextFor } from '../lib/desktop-menu';

// Connects Bankai Desktop's native macOS menu bar to the app: carries out its in-app commands (New Project, Settings,
// Go menu pages, Sign Out…) and tells it what is open so it enables and checks the right items. Renders nothing.
export default function DesktopMenuBridge() {
  const menu = desktopMenu();
  const navigate = useNavigate();
  const location = useLocation();
  const { user, setUser } = useCurrentUser();
  const context = menuContextFor(location.pathname, Boolean(user));
  const contextRef = useRef(context);
  contextRef.current = context;

  const { signedIn, projectId, page } = context;
  useEffect(() => {
    if (menu) void menu.setContext({ signedIn, projectId, page }).catch(() => undefined);
  }, [menu, signedIn, projectId, page]);

  useEffect(() => {
    if (!menu) return undefined;
    return menu.onCommand((command) => {
      const target = menuCommandTarget(command, contextRef.current);
      if (target === 'signOut') {
        void logout().catch(() => undefined).finally(() => { setUser(null); navigate('/login'); });
      } else if (target) {
        navigate(target);
      }
    });
  }, [menu, navigate, setUser]);

  return null;
}
