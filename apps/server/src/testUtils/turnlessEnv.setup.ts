// Agents run this suite from inside a live Turnless thread, whose environment
// names the live data root and Board session. Tests must not see either: the
// live data root would, for example, put every adapter test under the live
// write boundaries. Tests that need these set them explicitly.
for (const name of Object.keys(process.env))
  if (name.startsWith("TURNLESS_")) delete process.env[name];
