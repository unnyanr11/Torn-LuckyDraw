import { getLuckyDrawHandler, sendBackendUnavailable } from '../../vercel-handler.mjs';

export default async function handle(req, res) {
  try {
    return getLuckyDrawHandler()(req, res);
  } catch (error) {
    console.error('Lucky Draw campaign-details API initialization failed:', error?.message ?? error);
    return sendBackendUnavailable(res);
  }
}
