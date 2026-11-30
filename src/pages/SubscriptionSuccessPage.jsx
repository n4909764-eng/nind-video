import { useState, useEffect, useMemo } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { CheckCircle, ArrowLeft, Sparkles, Loader2 } from "lucide-react";
import axios from "axios";
import { useAppLanguage } from "../utils/translations";

const BACKEND_URL = process.env.REACT_APP_BACKEND_URL;
const API = `${BACKEND_URL}/api`;

// Generate random stars
const generateStars = (count) => {
  return Array.from({ length: count }).map((_, i) => ({
    id: i,
    left: Math.random() * 100,
    top: Math.random() * 100,
    size: Math.random() * 2 + 1,
    delay: Math.random() * 4,
    duration: Math.random() * 3 + 2,
  }));
};

export const SubscriptionSuccessPage = () => {
  const navigate = useNavigate();
  const { t } = useAppLanguage();
  const [searchParams] = useSearchParams();
  const sessionId = searchParams.get("session_id");
  
  const [status, setStatus] = useState("checking");
  const [paymentData, setPaymentData] = useState(null);
  const stars = useMemo(() => generateStars(100), []);

  // Reaching this page means checkout finished: don't show the "come back" offer on /upgrade later.
  useEffect(() => { try { sessionStorage.removeItem("nind_checkout_pending"); } catch (_) { /* ignore */ } }, []);

  useEffect(() => {
    if (!sessionId) { setStatus("error"); return; }
    let cancelled = false;
    let attempt = 0;
    // The subscription is activated by the Whop webhook, which can take a few seconds.
    const poll = async () => {
      if (cancelled) return;
      if (attempt++ >= 30) { setStatus("timeout"); return; }
      try {
        const { data } = await axios.get(`${API}/subscription/status/${sessionId}`);
        if (data.payment_status === "paid") {
          setStatus("success");
          setPaymentData(data);
          try {
            const u = JSON.parse(localStorage.getItem("slind_user") || "null");
            if (u) localStorage.setItem("slind_user", JSON.stringify({ ...u, credits: data.credits ?? u.credits, subscription_status: "active" }));
          } catch (_) { /* ignore */ }
          return;
        }
        if (data.status === "expired") { setStatus("expired"); return; }
        setTimeout(poll, 2000);
      } catch (error) {
        console.error("Error checking payment status:", error);
        setStatus("error");
      }
    };
    poll();
    return () => { cancelled = true; };
  }, [sessionId]);

  return (
    <div className="min-h-screen bg-black relative overflow-hidden flex items-center justify-center" data-testid="subscription-success-page">
      {/* Space Background */}
      <div className="space-bg">
        <div className="stars">
          {stars.map((star) => (
            <div
              key={star.id}
              className="star"
              style={{
                left: `${star.left}%`,
                top: `${star.top}%`,
                width: `${star.size}px`,
                height: `${star.size}px`,
                animationDelay: `${star.delay}s`,
                animationDuration: `${star.duration}s`,
              }}
            />
          ))}
        </div>
      </div>

      <div className="relative z-10 text-center px-4 max-w-md mx-auto">
        {status === "checking" && (
          <>
            <Loader2 className="w-16 h-16 mx-auto mb-6 text-white/80 animate-spin" />
            <h1 className="text-2xl font-bold mb-2">{t("confirmingPayment")}</h1>
            <p className="text-white/60">{t("pleaseWaitMoment")}</p>
          </>
        )}

        {status === "success" && (
          <>
            <div className="w-20 h-20 mx-auto mb-6 rounded-full bg-green-500/20 flex items-center justify-center">
              <CheckCircle className="w-12 h-12 text-green-400" />
            </div>
            <h1 className="text-3xl font-bold mb-2">{t("paymentSuccessful")}</h1>
            <p className="text-white/60 mb-6">
              {t("subscriptionActive")}
            </p>
            {false && (
              <p className="text-purple-400 font-semibold mb-6">
                План: {paymentData.metadata.plan_name}
              </p>
            )}
            <button
              onClick={() => navigate("/")}
              className="px-8 py-3 rounded-xl bg-white text-black font-semibold hover:bg-white/90 transition-all"
              data-testid="start-creating-btn"
            >
              {t("startCreating")}
            </button>
          </>
        )}

        {status === "timeout" && (
          <>
            <div className="w-20 h-20 mx-auto mb-6 rounded-full bg-yellow-500/20 flex items-center justify-center">
              <Sparkles className="w-12 h-12 text-yellow-400" />
            </div>
            <h1 className="text-2xl font-bold mb-2">{t("paymentProcessing")}</h1>
            <p className="text-white/60 mb-6">
              {t("paymentProcessingText")}
            </p>
            <button
              onClick={() => navigate("/")}
              className="px-8 py-3 rounded-xl glass-ios text-white font-semibold hover:bg-white/10 transition-all"
            >
              {t("backToHome")}
            </button>
          </>
        )}

        {(status === "error" || status === "expired") && (
          <>
            <div className="w-20 h-20 mx-auto mb-6 rounded-full bg-red-500/20 flex items-center justify-center">
              <ArrowLeft className="w-12 h-12 text-red-400" />
            </div>
            <h1 className="text-2xl font-bold mb-2">
              {status === "expired" ? t("sessionExpired") : t("somethingWrong")}
            </h1>
            <p className="text-white/60 mb-6">
              {status === "expired" 
                ? t("checkoutExpiredText")
                : t("paymentNotConfirmed")}
            </p>
            <button
              onClick={() => navigate("/upgrade")}
              className="px-8 py-3 rounded-xl glass-ios text-white font-semibold hover:bg-white/10 transition-all"
            >
              {t("backToPlans")}
            </button>
          </>
        )}
      </div>
    </div>
  );
};

export default SubscriptionSuccessPage;
