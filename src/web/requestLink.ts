import {
  DASHBOARD_BASE,
  DASHBOARD_PATHS,
} from '../lib/reports/dashboardPaths.js';
import { HOST_BASE } from './host/hostSession.js';

/**
 * A request post's Dashboard button points at /requests/<id> (publicRoutes).
 * The two sign-ins' cookies are scoped to /dashboard and /host, so that
 * address reads neither: it hands the browser to the staff dashboard's hop,
 * which sends a signed-in staff member to the queue and anyone else on to
 * the host site's hop, which sends the request's own host to their page and
 * anyone else to a chooser. Every target is a fixed path plus an id already
 * matched against REQUEST_ID_ONLY: never anything else from the request.
 */
export const REQUEST_LINK_PATH = '/request-link/:id';

const hop = (base: string, id: string) =>
  `${base}${REQUEST_LINK_PATH.replace(':id', id)}`;

/** Step 2: the staff dashboard's hop (sees dash_sid). */
export const dashboardRequestHop = (id: string) => hop(DASHBOARD_BASE, id);
/** Step 3: the host site's hop (sees host_sid). */
export const hostRequestHop = (id: string) => hop(HOST_BASE, id);

/** The queue, scrolled to the request's card (html.ts requestCardTarget) when the queue lists it. */
export const queueRequestTarget = (id: string) =>
  `${DASHBOARD_BASE}${DASHBOARD_PATHS.hostRequests}#request-${id}`;
/** The host's own page for the request. */
export const hostRequestTarget = (id: string) => `${HOST_BASE}/requests/${id}`;
