import { IOS_INSTALL_STEPS } from './install';

// The first thing a browser tab shows, where installing is what turns ratmap on: a whole
// screen, not a line over the map. ratmap's point is maps that work with no signal, and in
// a tab none can be downloaded — the browser may delete them (C1, C2). As a banner that
// read as a footnote to a working app (2026-12-01).
//
// Still with a way past it: the map can be looked at in a tab, and someone deciding
// whether to install may want to look first. That choice lasts the visit, and the banner
// keeps saying what is off.

export type InstallScreenKind =
  /** iOS Safari: the Share → Add to Home Screen steps, there being no install prompt. */
  | { kind: 'ios' }
  /** A browser with a real install prompt. */
  | { kind: 'prompt'; install: () => void };

const SCREEN_ID = 'install-screen';
const DISMISSED_KEY = 'ratmap.install-screen-dismissed';

/** Whether "Look at the map first" was chosen in this visit. */
export function installScreenDismissed(): boolean {
  try {
    return sessionStorage.getItem(DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

function rememberDismissed(): void {
  try {
    sessionStorage.setItem(DISMISSED_KEY, '1');
  } catch {
    // Private mode: it shows again next load, which is no harm.
  }
}

/** Cover the app with the install screen, unless it was put aside in this visit. */
export function showInstallScreen(screen: InstallScreenKind): void {
  if (installScreenDismissed()) return;
  hideInstallScreen();

  const root = document.createElement('div');
  root.id = SCREEN_ID;
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  root.setAttribute('aria-labelledby', 'install-screen-title');

  const card = document.createElement('div');
  card.className = 'install-screen-card';

  const mark = document.createElement('img');
  mark.className = 'install-screen-mark';
  mark.src = `${import.meta.env.BASE_URL}icons/mark.svg`;
  mark.alt = '';

  const title = document.createElement('h1');
  title.id = 'install-screen-title';
  title.textContent = screen.kind === 'ios' ? 'Add ratmap to your Home Screen' : 'Install ratmap';

  const lede = document.createElement('p');
  lede.className = 'install-screen-lede';
  lede.textContent =
    'ratmap downloads maps so they work with no signal. Only an installed app can keep ' +
    'them: in a browser tab, nothing can be downloaded.';

  card.append(mark, title, lede);

  let primary: HTMLElement;
  if (screen.kind === 'ios') {
    const steps = document.createElement('ol');
    steps.className = 'install-steps install-screen-steps';
    for (const step of IOS_INSTALL_STEPS) {
      const item = document.createElement('li');
      item.textContent = step;
      steps.append(item);
    }
    card.append(steps);
    primary = title;
    title.tabIndex = -1;
  } else {
    const install = document.createElement('button');
    install.type = 'button';
    install.className = 'install-screen-install';
    install.textContent = 'Install ratmap';
    install.addEventListener('click', () => screen.install());
    card.append(install);
    primary = install;
  }

  const later = document.createElement('button');
  later.type = 'button';
  later.className = 'install-screen-later';
  later.textContent = 'Look at the map first';
  later.addEventListener('click', () => {
    rememberDismissed();
    hideInstallScreen();
  });

  card.append(later);
  root.append(card);
  document.body.append(root);
  primary.focus({ preventScroll: true });
}

export function hideInstallScreen(): void {
  document.getElementById(SCREEN_ID)?.remove();
}
