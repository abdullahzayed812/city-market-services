import * as mysql from "mysql2/promise"; // For mysql.ResultSetHeader
import { Pool, RowDataPacket, PoolConnection, ResultSetHeader } from "mysql2/promise"; // Direct types
import { CustomerOrder } from "../../core/entities/customer-order.entity";
import { ICustomerOrderRepository, CustomerOrderListFilter } from "../../core/interfaces/customer-order.repository";
import { CustomerOrderStatus } from "@city-market/shared";
import { Database } from "@city-market/shared/node";

export class CustomerOrderRepository implements ICustomerOrderRepository {
  private pool: Pool;

  constructor(private db: Database) {
    this.pool = this.db.getPool();
  }

  async create(order: CustomerOrder, connection?: PoolConnection): Promise<CustomerOrder> {
    const conn = connection || this.pool;
    const query = `
      INSERT INTO customer_orders (
        id, customer_id, status, subtotal, delivery_fee,
        commission_amount, offer_discount_amount, total_amount, delivery_address, delivery_latitude,
        delivery_longitude, customer_notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;
    await conn.query(query, [
      order.id,
      order.customerId,
      order.status,
      order.subtotal,
      order.deliveryFee,
      order.commissionAmount,
      order.offerDiscountAmount ?? 0,
      order.totalAmount,
      order.deliveryAddress,
      order.deliveryLatitude || null,
      order.deliveryLongitude || null,
      order.customerNotes || null,
    ]);
    return order;
  }

  async findById(id: string, connection?: PoolConnection): Promise<CustomerOrder | null> {
    const conn = connection || this.pool;
    const query = "SELECT * FROM customer_orders WHERE id = ?";
    const [rows] = await conn.execute<RowDataPacket[]>(query, [id]);
    return rows.length > 0 ? this.mapToEntity(rows[0]) : null;
  }

  async findByIds(ids: string[], connection?: PoolConnection): Promise<CustomerOrder[]> {
    if (ids.length === 0) return [];
    const conn = connection || this.pool;
    const [rows] = await conn.query<RowDataPacket[]>("SELECT * FROM customer_orders WHERE id IN (?)", [ids]);
    return rows.map((row) => this.mapToEntity(row));
  }

  async findByIdWithLock(id: string, connection: PoolConnection): Promise<CustomerOrder | null> {
    const query = "SELECT * FROM customer_orders WHERE id = ? FOR UPDATE";
    const [rows] = await connection.execute<RowDataPacket[]>(query, [id]);
    return rows.length > 0 ? this.mapToEntity(rows[0]) : null;
  }

  async findByCustomer(customerId: string, limit: number, offset: number, connection?: PoolConnection): Promise<CustomerOrder[]> {
    const conn = connection || this.pool;
    const query = `
      SELECT co.*,
        (SELECT MIN(vo.customer_decision_deadline)
         FROM vendor_orders vo
         WHERE vo.customer_order_id = co.id AND vo.status = 'PROPOSAL_SENT') AS customer_decision_deadline
      FROM customer_orders co
      WHERE co.customer_id = ?
      ORDER BY co.created_at DESC
      LIMIT ? OFFSET ?
    `;
    const [rows] = await conn.query<RowDataPacket[]>(query, [customerId, limit, offset]);
    return rows.map((row) => this.mapToEntity(row));
  }

  async findByStatus(status: string, connection?: PoolConnection): Promise<CustomerOrder[]> {
    const conn = connection || this.pool;
    const query = "SELECT * FROM customer_orders WHERE status = ? ORDER BY created_at DESC";
    const [rows] = await conn.execute<RowDataPacket[]>(query, [status]);
    return rows.map((row) => this.mapToEntity(row));
  }

  private buildFilter(filter: CustomerOrderListFilter = {}): { where: string; params: any[] } {
    const clauses: string[] = [];
    const params: any[] = [];
    if (filter.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter.search) {
      clauses.push("id LIKE ?");
      params.push(`${filter.search.replace(/[%_\\]/g, "\\$&")}%`);
    }
    if (filter.createdFrom) {
      clauses.push("created_at >= ?");
      params.push(filter.createdFrom);
    }
    if (filter.createdTo) {
      clauses.push("created_at <= ?");
      params.push(filter.createdTo);
    }
    return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
  }

  async findAll(limit: number, offset: number, connection?: PoolConnection, filter: CustomerOrderListFilter = {}): Promise<CustomerOrder[]> {
    const conn = connection || this.pool;
    const { where, params } = this.buildFilter(filter);
    const query = `SELECT * FROM customer_orders ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`;
    const [rows] = await conn.query<RowDataPacket[]>(query, [...params, limit, offset]);
    return rows.map((row) => this.mapToEntity(row));
  }

  async countFiltered(filter: CustomerOrderListFilter): Promise<number> {
    const { where, params } = this.buildFilter(filter);
    const [rows] = await this.pool.query<RowDataPacket[]>(`SELECT COUNT(*) as count FROM customer_orders ${where}`, params);
    return rows[0].count;
  }

  async updateStatus(id: string, status: string, connection?: PoolConnection): Promise<void> {
    const conn = connection || this.pool;
    const query = "UPDATE customer_orders SET status = ? WHERE id = ?";
    await conn.query(query, [status, id]);
  }

  async update(id: string, data: Partial<CustomerOrder>, connection?: PoolConnection): Promise<void> {
    const conn = connection || this.pool;
    const fields: string[] = [];
    const values: any[] = [];

    if (data.status) {
      fields.push("status = ?");
      values.push(data.status);
    }
    if (data.cancellationReason) {
      fields.push("cancellation_reason = ?");
      values.push(data.cancellationReason);
    }
    if (data.subtotal !== undefined) {
      fields.push("subtotal = ?");
      values.push(data.subtotal);
    }
    if (data.deliveryFee !== undefined) {
      fields.push("delivery_fee = ?");
      values.push(data.deliveryFee);
    }
    if (data.commissionAmount !== undefined) {
      fields.push("commission_amount = ?");
      values.push(data.commissionAmount);
    }
    if (data.totalAmount !== undefined) {
      fields.push("total_amount = ?");
      values.push(data.totalAmount);
    }
    if (data.offerDiscountAmount !== undefined) {
      fields.push("offer_discount_amount = ?");
      values.push(data.offerDiscountAmount);
    }

    if (fields.length === 0) return;

    values.push(id);
    const query = `UPDATE customer_orders SET ${fields.join(", ")} WHERE id = ?`;
    await conn.execute(query, values);
  }

  async conditionalUpdateStatusToReady(id: string, connection?: PoolConnection): Promise<number> {
    const conn = connection || this.pool;
    const query = `
            UPDATE customer_orders
            SET status = ?
            WHERE id = ? AND status != ?
        `;
    const [result] = await conn.execute(query, [CustomerOrderStatus.READY, id, CustomerOrderStatus.READY]);
    return (result as mysql.ResultSetHeader).affectedRows;
  }

  async countAll(connection?: PoolConnection): Promise<number> {
    const conn = connection || this.pool;
    const [rows] = await conn.query<RowDataPacket[]>("SELECT COUNT(*) as count FROM customer_orders");
    return rows[0].count;
  }

  async countByCustomer(customerId: string, connection?: PoolConnection): Promise<number> {
    const conn = connection || this.pool;
    const [rows] = await conn.query<RowDataPacket[]>("SELECT COUNT(*) as count FROM customer_orders WHERE customer_id = ?", [customerId]);
    return rows[0].count;
  }

  async sumCommissionToday(status: string, connection?: PoolConnection): Promise<number> {
    const conn = connection || this.pool;
    const query = `
      SELECT COALESCE(SUM(commission_amount), 0) as total
      FROM customer_orders
      WHERE status = ? AND created_at >= CURDATE()
    `;
    const [rows] = await conn.query<RowDataPacket[]>(query, [status]);
    return parseFloat(rows[0].total);
  }

  private mapToEntity(row: any): CustomerOrder {
    return {
      id: row.id,
      customerId: row.customer_id,
      status: row.status,
      subtotal: parseFloat(row.subtotal),
      deliveryFee: parseFloat(row.delivery_fee),
      commissionAmount: parseFloat(row.commission_amount),
      offerDiscountAmount: parseFloat(row.offer_discount_amount ?? 0),
      totalAmount: parseFloat(row.total_amount),
      deliveryAddress: row.delivery_address,
      deliveryLatitude: row.delivery_latitude,
      deliveryLongitude: row.delivery_longitude,
      customerNotes: row.customer_notes,
      cancellationReason: row.cancellation_reason,
      customerDecisionDeadline: row.customer_decision_deadline ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
