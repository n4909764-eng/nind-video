import { Toaster as Sonner, toast } from "sonner";
import { useAppLanguage } from "@/utils/translations";

const Toaster = ({ toastOptions, ...props }) => {
  const { t } = useAppLanguage();
  const theme = (typeof document !== "undefined" && document.documentElement.getAttribute("data-theme")) || "dark";

  const mergedToastOptions = {
    ...(toastOptions || {}),
    classNames: {
      toast:
        "group toast group-[.toaster]:bg-background group-[.toaster]:text-foreground group-[.toaster]:border-border group-[.toaster]:shadow-lg",
      description: "group-[.toast]:text-muted-foreground",
      actionButton:
        "group-[.toast]:bg-primary group-[.toast]:text-primary-foreground",
      cancelButton:
        "group-[.toast]:bg-muted group-[.toast]:text-muted-foreground",
      ...(toastOptions?.classNames || {}),
    },
  }

  return (
    <Sonner
      theme={theme}
      className="toaster group"
      containerAriaLabel={t("toasterAria")}
      toastOptions={mergedToastOptions}
      {...props}
    />
  );
}

export { Toaster, toast }
