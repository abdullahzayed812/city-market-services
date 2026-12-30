import { BrowserRouter, Routes, Route } from "react-router-dom";
import MainLayout from "./layouts/MainLayout";
import Dashboard from "./pages/Dashboard";
import Orders from "./pages/Orders";
import Products from "./pages/Products";
import ProductSubmissions from "./pages/ProductSubmissions";
import Offers from "./pages/Offers";
import Inventory from "./pages/Inventory";
import Payouts from "./pages/Payouts";
import Profile from "./pages/Profile";
import Reviews from "./pages/Reviews";
import Settings from "./pages/Settings";
import LoginPage from "./pages/LoginPage";
import RegisterPage from "./pages/RegisterPage";
import VendorGate from "./components/VendorGate";
import NotFoundPage from "./pages/NotFoundPage";
import ProtectedRoute from "./components/ProtectedRoute";
import { AuthProvider, useAuth } from "./components/AuthProvider";
import { AppExperienceGate } from "./components/AppExperienceGate";
import { SocketProvider } from "./contexts/SocketContext";
import { Toaster } from "sonner";

// App Experience gate around every route (login and register included)
function AppExperienceBoundary({ children }: { children: React.ReactNode }) {
  const { user, token } = useAuth();
  return <AppExperienceGate activeWorkAvailable={!!(user || token)}>{children}</AppExperienceGate>;
}

function App() {
  return (
    <AuthProvider>
      <Toaster />
      <SocketProvider>
        <BrowserRouter>
          <AppExperienceBoundary>
            <Routes>
              <Route path="/login" element={<LoginPage />} />
              <Route path="/register" element={<RegisterPage />} />
              <Route
                element={
                  <ProtectedRoute>
                    <VendorGate>
                      <MainLayout />
                    </VendorGate>
                  </ProtectedRoute>
                }
              >
                <Route path="/" element={<Dashboard />} />
                <Route path="/orders" element={<Orders />} />
                <Route path="/products" element={<Products />} />
                <Route path="/product-submissions" element={<ProductSubmissions />} />
                <Route path="/offers" element={<Offers />} />
                <Route path="/inventory" element={<Inventory />} />
                <Route path="/payouts" element={<Payouts />} />
                <Route path="/reviews" element={<Reviews />} />
                <Route path="/profile" element={<Profile />} />
                <Route path="/settings" element={<Settings />} />
              </Route>
              <Route path="*" element={<NotFoundPage />} />
            </Routes>
          </AppExperienceBoundary>
        </BrowserRouter>
      </SocketProvider>
    </AuthProvider>
  );
}

export default App;
