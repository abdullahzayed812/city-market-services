import axios, { AxiosInstance } from "axios";
import { CustomerOrderStatus, VendorOrderStatus } from "@city-market/shared";
import { deliveryServiceAuthenticator } from "../../config/env"; // Import the authenticator
import { parseOrderCreatedAt } from "../../application/services/freelance-claim-gate";

export class OrderHttpClient {
  private readonly baseUrl: string;
  private axiosInstance: AxiosInstance;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
    this.axiosInstance = axios.create(); // Create base instance; headers will be dynamically added
  }

  private async getRequestConfig(userId?: string) {
    const serviceToken = await deliveryServiceAuthenticator.getServiceToken();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${serviceToken}`,
    };
    if (userId) {
      headers["X-User-Id"] = userId; // Propagate user ID from validated context
    }
    return { headers };
  }

  async getOrder(orderId: string, userId?: string): Promise<any> {
    // Changed to userId
    try {
      const config = await this.getRequestConfig(userId);
      const response = await this.axiosInstance.get(`${this.baseUrl}/customer-orders/${orderId}`, config);
      return response?.data?.data;
    } catch (error: any) {
      console.error(`Failed to fetch customer order ${orderId}:`, error.message);
      throw error;
    }
  }

  /**
   * MEM P1-08.6: creation instant (epoch ms) of a customer order as order-service stores it,
   * or null when the order or its createdAt is missing. Bounded (2 s): a freelance claim
   * waits on it only during a FREE_COURIER block. Throws on transport errors.
   */
  async getCustomerOrderCreatedAt(orderId: string): Promise<number | null> {
    const config = await this.getRequestConfig();
    const response = await this.axiosInstance.get(`${this.baseUrl}/customer-orders/${encodeURIComponent(orderId)}`, { ...config, timeout: 2000 });
    // Strict: ISO 8601 with an explicit zone only (MEM P1-08 D-D), never a local-time guess
    return parseOrderCreatedAt(response?.data?.data?.order?.createdAt);
  }

  // One call for many orders (order-service POST /customer-orders/batch); ids it
  // doesn't know are simply absent from the result.
  async getOrders(orderIds: string[], userId?: string): Promise<any[]> {
    if (orderIds.length === 0) return [];
    try {
      const config = await this.getRequestConfig(userId);
      const response = await this.axiosInstance.post(`${this.baseUrl}/customer-orders/batch`, { ids: orderIds }, config);
      return response?.data?.data || [];
    } catch (error: any) {
      console.error(`Failed to fetch ${orderIds.length} customer orders:`, error.message);
      throw error;
    }
  }

  // async updateCustomerOrderStatus(orderId: string, status: CustomerOrderStatus, userId?: string): Promise<void> { // Changed to userId
  //   try {
  //     const config = await this.getRequestConfig(userId);
  //     await this.axiosInstance.patch(
  //       `${this.baseUrl}/customer-orders/${orderId}/status`,
  //       { status },
  //       config
  //     );
  //   } catch (error: any) {
  //     console.error(`Failed to update customer order status for ${orderId}:`, error.message);
  //     throw error;
  //   }
  // }

  // async updateVendorOrderStatus(vendorOrderId: string, status: VendorOrderStatus, userId?: string): Promise<void> { // Changed to userId
  //   try {
  //     const config = await this.getRequestConfig(userId);
  //     await this.axiosInstance.patch(
  //       `${this.baseUrl}/vendor-orders/${vendorOrderId}/status`,
  //       { status },
  //       config
  //     );
  //   } catch (error: any) {
  //     console.error(`Failed to update vendor order status for ${vendorOrderId}:`, error.message);
  //     throw error;
  //   }
  // }
}
