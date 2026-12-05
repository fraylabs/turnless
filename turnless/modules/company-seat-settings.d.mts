// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
export function readPrivateJsonFile(filename: string, what?: string): unknown;
export function readCompanyServiceSeats(root: string): {
  recovery?: string;
  vault?: string;
  renderProbe?: string;
  renderLoginDigest?: string;
};
type MeetingProfile = { displayName: string; aliases: readonly string[] };
type MailCodeConnection = { connection: string; inboxId: string };
export function readCompanyMeetingProfile(root: string): MeetingProfile | undefined;
export function readCompanyMailCodeConnection(root: string): MailCodeConnection | undefined;
export function seedCompanyIssueLead(root: string, lead: string): boolean;
export function seedCompanySeatSettings(
  root: string,
  seats: {
    lead: string;
    recovery: string;
    vault: string;
    renderProbe?: string;
    renderLoginDigest?: string;
    meetingProfile?: MeetingProfile;
    mailCodeConnection?: MailCodeConnection;
  },
): void;
