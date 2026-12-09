import { AppAvailabilityClient, Logger } from "@city-market/shared/node";
import { Courier } from "../../core/entities/courier.entity";
import { Delivery } from "../../core/entities/delivery.entity";
import { ICourierRepository } from "../../core/interfaces/courier.repository";
import { DeliveryPublisher } from "../../infrastructure/messaging/DeliveryPublisher";
import { haversineKm, isCoordinate } from "../../utils/geo";

export interface DispatchConfig {
  freelanceEnabled: boolean;
  officePriorityWindowMins: number;
  freelanceRadiusKm: number;
  freelanceMaxCashHeld: number;
  courierLocationStaleMins: number;
}

/** FREE_COURIER availability (MEM P1-08, D-G): check() never throws (LKG, then fail open). */
export type NewJobAvailability = Pick<AppAvailabilityClient, "check" | "enforcement">;

// Decides which freelancers can see a delivery and tells them about it.
export class FreelanceDispatcher {
  constructor(
    readonly config: DispatchConfig,
    private courierRepo: ICourierRepository,
    private publisher: DeliveryPublisher,
    private availability?: NewJobAvailability,
  ) {}

  // Distance from the courier's last known location to the first pickup, or null when
  // either side has no coordinates.
  distanceKm(courier: Pick<Courier, "lastLatitude" | "lastLongitude">, delivery: Delivery): number | null {
    const pickup = delivery.pickupLocations[0];
    if (!pickup || !isCoordinate(pickup.latitude) || !isCoordinate(pickup.longitude)) return null;
    if (!isCoordinate(courier.lastLatitude) || !isCoordinate(courier.lastLongitude)) return null;
    return haversineKm(courier.lastLatitude, courier.lastLongitude, pickup.latitude, pickup.longitude);
  }

  // A pickup without coordinates can't be filtered, so everyone sees it.
  isWithinRadius(courier: Pick<Courier, "lastLatitude" | "lastLongitude">, delivery: Delivery): boolean {
    if (this.config.freelanceRadiusKm <= 0) return true;
    const distance = this.distanceKm(courier, delivery);
    return distance === null || distance <= this.config.freelanceRadiusKm;
  }

  // MEM P1-08 D-G: during an effective FREE_COURIER block (blockNewWork, any mode) no
  // "new job" announcement goes out. This method is the only producer of
  // DELIVERY_OPEN_TO_FREELANCE (push via notification-service, realtime pool signal via the
  // gateway), so suppressing here covers every path: new delivery, office window over,
  // courier release, pickup SLA re-pool. The pool stays readable (GET), and assigned-work,
  // status, claim and returned-to-pool events are untouched. shadow: logs, still sends.
  // off: never asks. Marketing outage: the client's LKG / fail open applies (sends).
  private async suppressedByBlock(delivery: Delivery): Promise<boolean> {
    if (!this.availability || this.availability.enforcement === "off") return false;
    const decision = await this.availability.check();
    if (!decision.blockNewWork) return false;
    if (this.availability.enforcement === "shadow") {
      Logger.info(`[Freelance] (shadow) would suppress new-job notification for delivery:${delivery.id} during a FREE_COURIER block (origin=${decision.origin})`);
      return false;
    }
    Logger.info(`[Freelance] new-job notification suppressed for delivery:${delivery.id}: FREE_COURIER block (origin=${decision.origin})`);
    return true;
  }

  async notifyDeliveryOpen(delivery: Delivery): Promise<void> {
    if (!this.config.freelanceEnabled) return;
    try {
      if (await this.suppressedByBlock(delivery)) return;
      const freelancers = await this.courierRepo.findActiveFreelancers(this.config.courierLocationStaleMins);
      const courierUserIds = freelancers.filter((c) => this.isWithinRadius(c, delivery)).map((c) => c.userId);
      await this.publisher.publishDeliveryOpenToFreelance({ deliveryId: delivery.id, courierUserIds });
      Logger.info(`[Freelance] delivery:${delivery.id} open to ${courierUserIds.length} nearby freelancer(s)`);
    } catch (error: any) {
      Logger.warn(`[Freelance] Failed to notify freelancers for delivery:${delivery.id}: ${error.message}`);
    }
  }
}
