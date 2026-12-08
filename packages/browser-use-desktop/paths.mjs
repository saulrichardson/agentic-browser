import {fileURLToPath} from 'node:url';

// Repository root shared by the local host and /opt/browser in the guest.
export const root = fileURLToPath(new URL('../../', import.meta.url));
