/**
 * Scheduled drain of the Indeed inbox. It never contacts Indeed.
 */
import { withUsage } from '../lib/usage';
import { processIndeedInbox } from '../sources/indeed/inbox';

export const handler = withUsage(async () => processIndeedInbox(Date.now()));
