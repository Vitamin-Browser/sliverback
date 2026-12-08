export function sliverbackOwnerHeaders(env = process.env) {
  const headers = {};
  if (env.SLIVERBACK_CONTAINER) headers['X-Vitamin-Container'] = env.SLIVERBACK_CONTAINER;
  if (env.SLIVERBACK_PROFILE) headers['X-Vitamin-Profile'] = env.SLIVERBACK_PROFILE;
  return headers;
}

