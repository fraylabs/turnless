// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
/** Safe, human-readable directory names used beneath a company's workspace parent. */
function folderSegment(name, fallback) {
  const segment = name
    .trim()
    .replace(/[\\/<>:"|?*\0-\x1f]/g, "-")
    .replace(/\s+/g, " ");
  return segment && segment !== "." && segment !== ".." ? segment : fallback;
}

export function companyFolderSegment(name) {
  return folderSegment(name, "Company");
}

export function teamFolderSegment(name) {
  return folderSegment(name, "Work");
}

export function defaultCompanyFolder(home, name) {
  return `${home.replace(/\/$/, "")}/Turnless/${companyFolderSegment(name)}`;
}
