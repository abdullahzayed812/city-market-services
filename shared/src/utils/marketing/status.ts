import { CampaignStatus, OfferDisplayStatus, OfferStatus, ScheduleDisplayStatus } from "../../enums/marketing.enum.js";

// Time-derived states. The stored status never says SCHEDULED/ACTIVE/EXPIRED, so a late or
// missed job can never leave something live after its end (same rule as App Experience rules).
// Instants are epoch milliseconds; a window is [startsAt, endsAt).

export interface Window {
  startsAt: number;
  endsAt: number | null;
}

export const inWindow = (w: Window, now: number): boolean => w.startsAt <= now && (w.endsAt === null || now < w.endsAt);

/** Campaigns and ads share this mapping (their stored statuses have the same shape). */
export function scheduleDisplayStatus(status: string, w: Window, now: number): ScheduleDisplayStatus {
  if (status === "DRAFT") return ScheduleDisplayStatus.DRAFT;
  if (status === "ARCHIVED") return ScheduleDisplayStatus.ARCHIVED;
  if (w.endsAt !== null && now >= w.endsAt) return ScheduleDisplayStatus.ENDED;
  if (status === "PAUSED") return ScheduleDisplayStatus.PAUSED;
  return now < w.startsAt ? ScheduleDisplayStatus.SCHEDULED : ScheduleDisplayStatus.LIVE;
}

export interface OfferTimeState extends Window {
  status: OfferStatus;
  endsAt: number;
}

export interface CampaignTimeState {
  status: CampaignStatus;
  startsAt: number;
  endsAt: number;
}

/**
 * What an offer is right now. An approved offer is SCHEDULED before its start, ACTIVE inside
 * its window, EXPIRED after its end or once its campaign ended or was archived. Anything not
 * yet decided also EXPIRES with its own end (it can never go live any more).
 */
export function offerDisplayStatus(offer: OfferTimeState, campaign: CampaignTimeState | null, now: number): OfferDisplayStatus {
  const campaignOver = campaign !== null && (campaign.status === CampaignStatus.ARCHIVED || now >= campaign.endsAt);
  switch (offer.status) {
    case OfferStatus.REJECTED:
      return OfferDisplayStatus.REJECTED;
    case OfferStatus.WITHDRAWN:
      return OfferDisplayStatus.WITHDRAWN;
    case OfferStatus.APPROVED:
      if (now >= offer.endsAt || campaignOver) return OfferDisplayStatus.EXPIRED;
      return now < offer.startsAt ? OfferDisplayStatus.SCHEDULED : OfferDisplayStatus.ACTIVE;
    case OfferStatus.PAUSED:
      return now >= offer.endsAt || campaignOver ? OfferDisplayStatus.EXPIRED : OfferDisplayStatus.PAUSED;
    case OfferStatus.DRAFT:
      return now >= offer.endsAt || campaignOver ? OfferDisplayStatus.EXPIRED : OfferDisplayStatus.DRAFT;
    case OfferStatus.PENDING_REVIEW:
      return now >= offer.endsAt || campaignOver ? OfferDisplayStatus.EXPIRED : OfferDisplayStatus.PENDING_REVIEW;
    default:
      return OfferDisplayStatus.EXPIRED;
  }
}

/**
 * May customers get this offer's price right now? Approved, inside its window, and its
 * campaign is published and running. (Product price and availability are checked by the caller.)
 */
export function isOfferServable(offer: OfferTimeState, campaign: CampaignTimeState, now: number): boolean {
  return (
    offer.status === OfferStatus.APPROVED &&
    inWindow(offer, now) &&
    campaign.status === CampaignStatus.PUBLISHED &&
    now >= campaign.startsAt &&
    now < campaign.endsAt
  );
}
