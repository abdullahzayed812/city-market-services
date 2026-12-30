import { CommissionTier } from "../entities/commission-tier.entity";

export interface ICommissionTierRepository {
    /** Pass the transaction's connection when called inside one (never wait for a second pool connection). */
    findAll(connection?: any): Promise<CommissionTier[]>;
    findById(id: string): Promise<CommissionTier | null>;
    create(tier: CommissionTier): Promise<void>;
    update(id: string, tier: Partial<CommissionTier>): Promise<void>;
    delete(id: string): Promise<void>;
    findByAmount(amount: number): Promise<CommissionTier | null>;
}
