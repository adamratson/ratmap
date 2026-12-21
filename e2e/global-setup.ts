import { ensureRegionCache } from './local-region';

export default async function globalSetup(): Promise<void> {
  await ensureRegionCache();
}
