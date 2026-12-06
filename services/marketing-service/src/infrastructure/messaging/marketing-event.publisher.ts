import { randomUUID } from "crypto";
import { BaseEvent, EventType } from "@city-market/shared";

export interface EventBus {
  publish(event: BaseEvent): Promise<void>;
}

// Wraps the shared RabbitMQ bus so services publish typed events with an id and timestamp.
// Callers publish after their transaction commits.
export class MarketingEventPublisher {
  constructor(private readonly bus: EventBus) {}

  async publish(type: EventType, payload: Record<string, unknown>): Promise<void> {
    await this.bus.publish({ id: randomUUID(), type, timestamp: new Date(), payload });
  }
}
