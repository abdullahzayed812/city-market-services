import { createMarketingMerchantApi, type MemAdminHttp } from "@city-market/shared";
import apiClient from "./client";

// Marketing platform, store side (open campaigns, own offers): the shared merchant client on
// this app's authenticated axios instance.
export const merchantMarketing = createMarketingMerchantApi(apiClient as unknown as MemAdminHttp);
