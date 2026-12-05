// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
export const COMPANY_MAX_CHARS: number;
export const COMPANY_INTRO_MAX_CHARS: number;
export function readCompany(root: string): string;
export function writeCompany(root: string, text: string): { characters: number; limit: number };
