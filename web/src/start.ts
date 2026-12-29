/// <reference types="vite/client" />
// The page starts here: first who it is, then the app.
import { enter } from './account';

// never a password over a connection that others can read
if (import.meta.env.PROD && location.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(location.hostname)) location.protocol = 'https:';
else if (await enter()) await import('./main');
