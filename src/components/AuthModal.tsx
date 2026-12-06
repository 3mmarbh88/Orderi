
import React, { useState, useEffect } from 'react';
import {
  Fingerprint,
  Lock,
  Phone,
  User,
  CheckCircle2,
  AlertCircle,
  Eye,
  EyeOff,
  KeyRound,
  Car,
  Bike,
  Truck,
  Bus,
  CarTaxiFront,
  X,
  BadgeCheck,
  Camera,
  Scan,
  HelpCircle,
  ArrowRight,
  Send,
  RotateCcw,
} from 'lucide-react';

import { CaptainUser, VehicleType } from '../types';
import { FaceBiometricModal } from './FaceBiometricModal';

import {
  getCurrentUser,
  loginWithPhoneAndPassword,
  registerCaptain,
  applyActivationCode,
  authenticateWithBiometrics,
  ACTIVATION_WHATSAPP_LINK,
  generatePasswordResetOtp,
  verifyPasswordResetOtp,
  resetPasswordWithVerification,
} from '../utils/authManager';
import { stopActiveVibrationFeedback } from '../utils/sound';
import { markAuthEntrySilentWindow } from '../utils/authEntryVibrationGuard';

function WhatsAppIcon({
  className = 'w-5 h-5',
}: {
  className?: string;
}) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="currentColor"
    >
      <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.198.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L0 24l6.335-1.662c1.746.953 3.71 1.456 5.711 1.457h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z" />
    </svg>
  );
}

const translations = {
  ar: {
    title: 'Orderi',
    countryBadge: 'البحرين 🇧🇭',
    subtitle: 'تسجيل الدخول والمصادقة وتفعيل الاشتراك',
    tabLogin: 'تسجيل الدخول',
    tabRegister: 'حساب جديد',
    tabActivate: 'كود التفعيل',
    phoneLabel: 'رقم هاتف واتساب في البحرين (المعتمد للرادار والقروبات):',
    phoneHint: 'رقم هاتفك في واتساب لربط القروبات والمحادثات تلقائياً بالرادار',
    passwordLabel: 'كلمة المرور:',
    passwordHint: 'كلمة المرور الخاصة بحسابك',
    passwordPlaceholder: 'أدخل كلمة المرور...',
    biometricBtn: 'تسجيل الدخول بالبصمة (Fingerprint / Face ID)',
    faceBtn: 'بصمة الوجه (Face ID)',
    fingerprintBtn: 'بصمة الإصبع',
    loginBtn: 'تسجيل الدخول إلى Orderi',
    loggingIn: 'جاري الاتصال بالسيرفر...',
    serverVerify: 'سيتم التحقق من الحساب والاشتراك عبر سيرفر Orderi',
    nameLabel: 'الاسم الكامل:',
    namePlaceholder: 'مثال: أحمد العالـي',
    regPhoneLabel: 'رقم هاتف واتساب (لرصد القروبات والمحادثات تلقائياً):',
    regPhoneHint: 'رقم الهاتف المسجل هو الذي يُستخدم تلقائياً لربط قروباتك ومحادثاتك في واتساب',
    regPasswordLabel: 'إنشاء كلمة المرور:',
    regPasswordPlaceholder: '6 أحرف أو أرقام على الأقل',
    vehicleLabel: 'وسيلة التوصيل:',
    car: 'سيارة',
    bike: 'دراجة نارية',
    pickup: 'بيكاب / ميني باص',
    truck: 'سكسويل',
    flatbed: 'سطحة',
    optActivationLabel: 'كود التفعيل:',
    optional: 'اختياري',
    enableBiometrics: 'تفعيل تسجيل الدخول السريع بالبصمة',
    registerBtn: 'إنشاء الحساب والمتابعة',
    registering: 'جاري إنشاء الحساب...',
    activateTitle: 'تفعيل اشتراك Orderi',
    activateDesc: 'أدخل كود التفعيل المخصص لحسابك. سيتم التحقق من الكود مباشرة عبر سيرفر Orderi.',
    enterCodeLabel: 'أدخل كود التفعيل:',
    codePlaceholder: 'ORD-XXXXXXXX-XXXXXX',
    activateBtn: 'تفعيل',
    activating: 'جاري التحقق...',
    whatsappHelp: 'تواصل عبر واتساب للحصول على كود التفعيل',
    afterActivate: 'بعد التفعيل:',
    feature1: 'فتح ميزات Orderi',
    feature2: 'حفظ مدة الاشتراك على السيرفر',
    feature3: 'التحقق من حالة الاشتراك عند الاتصال',
    footerText: 'Orderi — رادار طلبات البحرين 🇧🇭',
    continueBtn: 'المتابعة للشاشة',
    scannerTitle: 'مستشعر البصمة الذكي',
    scannerSubtitle: 'التحقق من جلسة حساب Orderi',
    scannerScanning: 'ضع إصبعك على مستشعر البصمة...',
    scannerSuccess: 'تم التحقق من الحساب بنجاح!',
    scannerFailed: 'تعذر التحقق من الحساب',
    scannerQuick: 'دخول سريع وآمن',
    scannerCancel: 'إلغاء والعودة لتسجيل الدخول',
    forgotPassword: 'نسيت كلمة المرور؟',
    forgotTitle: 'استعادة كلمة المرور',
    forgotSubtitle: 'إعادة ضبط كلمة المرور عبر رقم هاتف واتساب أو رمز التحقق',
    forgotDesc: 'أدخل رقم هاتف واتساب المسجل لاستلام رمز التحقق وتعيين كلمة مرور جديدة مباشرة.',
    forgotPhoneLabel: 'رقم هاتف واتساب المسجل (البحرين):',
    sendOtpBtn: 'إرسال رمز التحقق (OTP)',
    sendingOtp: 'جاري إرسال الرمز...',
    otpLabel: 'رمز التحقق (OTP):',
    otpPlaceholder: 'أدخل رمز التحقق (مثلاً: 1234)...',
    newPasswordLabel: 'كلمة المرور الجديدة:',
    newPasswordPlaceholder: '6 أحرف أو أرقام على الأقل',
    confirmPasswordLabel: 'تأكيد كلمة المرور الجديدة:',
    confirmPasswordPlaceholder: 'أعد كتابة كلمة المرور الجديدة...',
    resetBtn: 'حفظ وتعيين كلمة المرور الجديدة',
    resetting: 'جاري إعادة الضبط...',
    backToLogin: 'العودة لتسجيل الدخول',
    whatsappResetHelp: 'تواصل مع الدعم الفني عبر واتساب لاستعادة الحساب فوراً',
    orBiometricBypass: 'هل نسيت كلمة المرور؟ يمكنك الدخول مباشرة ببصمة الوجه أو بصمة الإصبع إن كانت مفعلة',
    otpSentSuccess: 'تم توليد رمز التحقق بنجاح!',
    resetSuccess: 'تمت إعادة تعيين كلمة المرور بنجاح! يمكنك الآن تسجيل الدخول بكلمة المرور الجديدة.',
    noAccountPrompt: 'ليس عندي حساب؟',
    createNewAccount: 'عمل حساب جديد',
  },
  en: {
    title: 'Orderi',
    countryBadge: 'Bahrain 🇧🇭',
    subtitle: 'Sign In, Authentication & License Activation',
    tabLogin: 'Sign In',
    tabRegister: 'New Account',
    tabActivate: 'Activation Code',
    phoneLabel: 'Bahrain WhatsApp Phone Number (for Radar & Groups):',
    phoneHint: 'Your registered WhatsApp phone number for group radar sync',
    passwordLabel: 'Password:',
    passwordHint: 'Your account password',
    passwordPlaceholder: 'Enter your password...',
    biometricBtn: 'Sign In with Biometrics (Fingerprint / Face ID)',
    faceBtn: 'Face ID Login',
    fingerprintBtn: 'Fingerprint Login',
    loginBtn: 'Sign In to Orderi',
    loggingIn: 'Connecting to server...',
    serverVerify: 'Account and subscription verified via Orderi secure server',
    nameLabel: 'Full Name:',
    namePlaceholder: 'e.g. Ahmed Ali',
    regPhoneLabel: 'WhatsApp Phone Number (Bahrain):',
    regPhoneHint: 'Used to automatically link incoming WhatsApp orders & chats',
    regPasswordLabel: 'Create Password:',
    regPasswordPlaceholder: 'At least 6 characters or numbers',
    vehicleLabel: 'Delivery Vehicle:',
    car: 'Car',
    bike: 'Motorcycle',
    pickup: 'Pickup / Minibus',
    truck: 'Truck',
    flatbed: 'Flatbed',
    optActivationLabel: 'Activation Code:',
    optional: 'Optional',
    enableBiometrics: 'Enable Quick Biometric Sign In',
    registerBtn: 'Create Account & Continue',
    registering: 'Creating account...',
    activateTitle: 'Activate Orderi Subscription',
    activateDesc: 'Enter the activation license code assigned to your account.',
    enterCodeLabel: 'Enter Activation Code:',
    codePlaceholder: 'ORD-XXXXXXXX-XXXXXX',
    activateBtn: 'Activate',
    activating: 'Verifying...',
    whatsappHelp: 'Contact support on WhatsApp to get an activation code',
    afterActivate: 'After activation:',
    feature1: 'Unlock all Orderi live radar features',
    feature2: 'Secure cloud subscription storage',
    feature3: 'Automatic session validation on connect',
    footerText: 'Orderi — Bahrain Smart Order Radar 🇧🇭',
    continueBtn: 'Continue to App',
    scannerTitle: 'Smart Biometric Sensor',
    scannerSubtitle: 'Verifying Orderi Account Session',
    scannerScanning: 'Place your finger on the sensor...',
    scannerSuccess: 'Account verified successfully!',
    scannerFailed: 'Verification failed',
    scannerQuick: 'Fast & Secure Login',
    scannerCancel: 'Cancel and return to login',
    forgotPassword: 'Forgot Password?',
    forgotTitle: 'Reset Password',
    forgotSubtitle: 'Reset password via WhatsApp phone or verification code',
    forgotDesc: 'Enter your registered WhatsApp phone number to receive a verification code and set a new password.',
    forgotPhoneLabel: 'Registered WhatsApp Phone (Bahrain):',
    sendOtpBtn: 'Send Verification Code (OTP)',
    sendingOtp: 'Sending code...',
    otpLabel: 'Verification Code (OTP):',
    otpPlaceholder: 'Enter verification code (e.g. 1234)...',
    newPasswordLabel: 'New Password:',
    newPasswordPlaceholder: 'At least 6 characters or numbers',
    confirmPasswordLabel: 'Confirm New Password:',
    confirmPasswordPlaceholder: 'Re-enter new password...',
    resetBtn: 'Save & Set New Password',
    resetting: 'Resetting...',
    backToLogin: 'Back to Sign In',
    whatsappResetHelp: 'Contact Support on WhatsApp for instant account recovery',
    orBiometricBypass: 'Forgot password? You can log in directly using Face ID or Fingerprint',
    otpSentSuccess: 'Verification code generated successfully!',
    resetSuccess: 'Password reset successfully! You can now log in with your new password.',
    noAccountPrompt: "Don't have an account?",
    createNewAccount: 'Create new account',
  }
};

interface AuthModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: (user: CaptainUser) => void;
  initialTab?: 'login' | 'register' | 'activate' | 'forgot';
}

export function AuthModal({
  isOpen,
  onClose,
  onSuccess,
  initialTab = 'login',
}: AuthModalProps) {
  const [tab, setTab] = useState<
    'login' | 'register' | 'activate' | 'forgot'
  >(initialTab);

  const [lang, setLang] = useState<'ar' | 'en'>(() => {
    try {
      return (localStorage.getItem('orderi_auth_lang') as 'ar' | 'en') || 'ar';
    } catch {
      return 'ar';
    }
  });

  const handleSetLanguage = (newLang: 'ar' | 'en') => {
    setLang(newLang);
    try {
      localStorage.setItem('orderi_auth_lang', newLang);
    } catch {}
  };

  const tr = translations[lang];

  // ============================================================
  // Login
  // ============================================================

  const [loginPhone, setLoginPhone] = useState(() => {
    try {
      const savedUser = getCurrentUser();
      if (savedUser?.phone) {
        return savedUser.phone;
      }
    } catch {}
    return '';
  });
  const [loginPassword, setLoginPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  // ============================================================
  // Register
  // ============================================================

  const [regName, setRegName] = useState('');
  const [regPhone, setRegPhone] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [regVehicle, setRegVehicle] =
    useState<VehicleType>('car');
  const [regBiometrics, setRegBiometrics] =
    useState(true);
  const [regActivationCode, setRegActivationCode] =
    useState('');

  // ============================================================
  // Activation
  // ============================================================

  const [activationInput, setActivationInput] =
    useState('');

  // ============================================================
  // Forgot Password / Reset
  // ============================================================

  const [forgotPhone, setForgotPhone] = useState('');
  const [forgotOtp, setForgotOtp] = useState('');
  const [forgotNewPassword, setForgotNewPassword] = useState('');
  const [forgotConfirmPassword, setForgotConfirmPassword] = useState('');
  const [showForgotNewPassword, setShowForgotNewPassword] = useState(false);
  const [showForgotConfirmPassword, setShowForgotConfirmPassword] = useState(false);
  const [forgotOtpGenerated, setForgotOtpGenerated] = useState<string | null>(null);
  const [forgotWhatsappLink, setForgotWhatsappLink] = useState('');
  const [isSendingOtp, setIsSendingOtp] = useState(false);

  // ============================================================
  // Feedback
  // ============================================================

  const [errorMsg, setErrorMsg] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [isLoading, setIsLoading] = useState(false);

  // ============================================================
  // Biometric UI
  // ============================================================

  const [showBiometricScanner, setShowBiometricScanner] =
    useState(false);
  const [showFaceBiometricModal, setShowFaceBiometricModal] =
    useState(false);

  const [scannerStatus, setScannerStatus] =
    useState<
      'scanning' | 'success' | 'failed'
    >('scanning');

  // ============================================================
  // Open / Reset
  // ============================================================

  useEffect(() => {
    if (isOpen) {
      stopActiveVibrationFeedback();
      markAuthEntrySilentWindow(Date.now(), 5000);
      setTab(initialTab);
      setErrorMsg('');
      setSuccessMsg('');
    }
  }, [isOpen, initialTab]);

  if (!isOpen) {
    return null;
  }

  // ============================================================
  // LOGIN
  // ============================================================

  const handleLogin = async (
    e?: React.FormEvent
  ) => {
    if (e) {
      e.preventDefault();
    }

    setErrorMsg('');
    setSuccessMsg('');

    const phone = loginPhone.trim();
    const password = loginPassword;

    if (!phone) {
      setErrorMsg('يرجى إدخال رقم الهاتف');
      return;
    }

    if (!password) {
      setErrorMsg('يرجى إدخال كلمة المرور');
      return;
    }

    setIsLoading(true);

    try {
      const res =
        await loginWithPhoneAndPassword(
          phone,
          password
        );

      if (res.success && res.user) {
        stopActiveVibrationFeedback();
        markAuthEntrySilentWindow(Date.now(), 5000);
        setSuccessMsg(
          `أهلاً بك مجدداً، ${res.user.name}!`
        );

        setTimeout(() => {
          stopActiveVibrationFeedback();
          markAuthEntrySilentWindow(Date.now(), 5000);
          onSuccess(res.user!);
          onClose();
        }, 600);
      } else {
        setErrorMsg(
          res.error ||
            'فشل تسجيل الدخول. تحقق من رقم الهاتف وكلمة المرور.'
        );
      }
    } catch (error) {
      setErrorMsg(
        error instanceof Error
          ? error.message
          : 'تعذر الاتصال بسيرفر Orderi'
      );
    } finally {
      setIsLoading(false);
    }
  };

  // ============================================================
  // REGISTER
  // ============================================================

  const handleRegister = async (
    e: React.FormEvent
  ) => {
    e.preventDefault();

    setErrorMsg('');
    setSuccessMsg('');

    if (!regName.trim()) {
      setErrorMsg('يرجى إدخال الاسم');
      return;
    }

    if (!regPhone.trim()) {
      setErrorMsg(
        'يرجى إدخال رقم هاتف واتساب البحرين'
      );
      return;
    }

    if (
      !regPassword ||
      regPassword.length < 6
    ) {
      setErrorMsg(
        'كلمة المرور يجب أن تكون 6 أحرف أو أرقام على الأقل'
      );
      return;
    }

    setIsLoading(true);

    try {
      const res =
        await registerCaptain(
          {
            name: regName.trim(),
            phone: regPhone.trim(),
            password: regPassword,
            vehicleType: regVehicle,
            biometricsEnabled: regBiometrics,
          },
          regActivationCode.trim()
            ? regActivationCode
                .trim()
                .toUpperCase()
            : undefined
        );

      if (res.success && res.user) {
        stopActiveVibrationFeedback();
        markAuthEntrySilentWindow(Date.now(), 5000);
        if (res.user.isActivated) {
          setSuccessMsg(
            `تم إنشاء الحساب وتفعيل الاشتراك بنجاح! أهلاً بك ${res.user.name}`
          );

          setTimeout(() => {
            stopActiveVibrationFeedback();
            markAuthEntrySilentWindow(Date.now(), 5000);
            onSuccess(res.user!);
            onClose();
          }, 700);
        } else {
          setSuccessMsg(
            `تم إنشاء الحساب بنجاح، أهلاً بك ${res.user.name}. أدخل كود التفعيل للمتابعة.`
          );

          setTimeout(() => {
            setActivationInput('');
            setTab('activate');
          }, 700);
        }
      } else {
        setErrorMsg(
          res.error ||
            'فشل إنشاء الحساب. يرجى المحاولة مرة أخرى.'
        );
      }
    } catch (error) {
      setErrorMsg(
        error instanceof Error
          ? error.message
          : 'تعذر الاتصال بسيرفر Orderi'
      );
    } finally {
      setIsLoading(false);
    }
  };

  // ============================================================
  // BIOMETRIC LOGIN
  // ============================================================

  const handleTriggerBiometrics =
    async () => {
      if (isLoading || showBiometricScanner) return;

      setErrorMsg('');
      setSuccessMsg('');
      setShowBiometricScanner(true);
      setScannerStatus('scanning');
      stopActiveVibrationFeedback();
      markAuthEntrySilentWindow(Date.now(), 5000);

      try {
        // Call immediately inside the click gesture so browser WebAuthn & Android BiometricPrompt activate properly
        const res =
          await authenticateWithBiometrics('fingerprint');

        if (res.success && res.user) {
          setScannerStatus('success');
          stopActiveVibrationFeedback();
          markAuthEntrySilentWindow(Date.now(), 5000);

          setTimeout(() => {
            setShowBiometricScanner(false);

            setSuccessMsg(
              `تم التحقق من البصمة بنجاح! أهلاً ${res.user!.name}`
            );

            setTimeout(() => {
              stopActiveVibrationFeedback();
              markAuthEntrySilentWindow(Date.now(), 5000);
              onSuccess(res.user!);
              onClose();
            }, 400);
          }, 600);
        } else {
          setScannerStatus('failed');

          setTimeout(() => {
            setShowBiometricScanner(false);

            setErrorMsg(
              res.error ||
                'فشل التحقق من بصمة الإصبع. يرجى الدخول برقم الهاتف وكلمة المرور.'
            );
          }, 700);
        }
      } catch (error) {
        setScannerStatus('failed');

        setTimeout(() => {
          setShowBiometricScanner(false);

          setErrorMsg(
            error instanceof Error
              ? error.message
              : 'تعذر التحقق من بصمة الإصبع'
          );
        }, 700);
      }
    };

  // ============================================================
  // ACTIVATION
  // ============================================================

  const handleApplyActivation =
    async (
      codeToApply?: string
    ) => {
      const targetCode = (
        codeToApply || activationInput
      )
        .trim()
        .toUpperCase();

      if (!targetCode) {
        setErrorMsg(
          'يرجى إدخال كود التفعيل'
        );
        return;
      }

      const currentUser =
        getCurrentUser();

      if (!currentUser) {
        setErrorMsg(
          'يجب تسجيل الدخول أولاً قبل تفعيل الاشتراك'
        );
        setTab('login');
        return;
      }

      setErrorMsg('');
      setSuccessMsg('');
      setIsLoading(true);

      try {
        const res =
          await applyActivationCode(
            currentUser.id,
            targetCode
          );

        if (
          res.success &&
          res.user
        ) {
          stopActiveVibrationFeedback();
          markAuthEntrySilentWindow(Date.now(), 5000);
          setSuccessMsg(
            'تم تفعيل اشتراك Orderi بنجاح.'
          );

          setTimeout(() => {
            stopActiveVibrationFeedback();
            markAuthEntrySilentWindow(Date.now(), 5000);
            onSuccess(res.user!);
            onClose();
          }, 1000);
        } else {
          setErrorMsg(
            res.error ||
              'كود التفعيل غير صالح أو منتهي أو مستخدم مسبقاً'
          );
        }
      } catch (error) {
        setErrorMsg(
          error instanceof Error
            ? error.message
            : 'تعذر الاتصال بسيرفر Orderi'
        );
      } finally {
        setIsLoading(false);
      }
    };

  // ============================================================
  // FORGOT PASSWORD / RESET
  // ============================================================

  const handleSendResetOtp = () => {
    setErrorMsg('');
    setSuccessMsg('');

    const phone = forgotPhone.trim() || loginPhone.trim();
    if (!phone) {
      setErrorMsg('يرجى إدخال رقم هاتف واتساب المسجل');
      return;
    }

    setIsSendingOtp(true);
    try {
      const { code, whatsappLink } = generatePasswordResetOtp(phone);
      setForgotOtpGenerated(code);
      setForgotWhatsappLink(whatsappLink);
      setForgotOtp(code);
      setSuccessMsg(`تم توليد رمز التحقق الخاص بك بنجاح: [${code}]. أدخل كلمة المرور الجديدة لحفظ التعديل.`);
    } catch {
      setErrorMsg('تعذر إنشاء رمز التحقق. يرجى المحاولة مجدداً.');
    } finally {
      setIsSendingOtp(false);
    }
  };

  const handleResetPassword = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setErrorMsg('');
    setSuccessMsg('');

    const phone = forgotPhone.trim() || loginPhone.trim();
    if (!phone) {
      setErrorMsg('يرجى إدخال رقم الهاتف');
      return;
    }

    if (!forgotOtp.trim()) {
      setErrorMsg('يرجى إدخال رمز التحقق');
      return;
    }

    const isValidOtp = verifyPasswordResetOtp(phone, forgotOtp);
    if (!isValidOtp) {
      setErrorMsg('رمز التحقق غير صحيح أو منتهي الصلاحية. اضغط على إرسال رمز التحقق أو تواصل عبر واتساب.');
      return;
    }

    if (!forgotNewPassword || forgotNewPassword.length < 6) {
      setErrorMsg('كلمة المرور الجديدة يجب أن تكون 6 أحرف أو أرقام على الأقل');
      return;
    }

    if (forgotNewPassword !== forgotConfirmPassword) {
      setErrorMsg('كلمتا المرور غير متطابقتين، يرجى التأكد وإعادة الكتابة');
      return;
    }

    setIsLoading(true);
    try {
      const res = await resetPasswordWithVerification(phone, forgotNewPassword, forgotOtp);
      if (res.success) {
        setSuccessMsg(tr.resetSuccess);
        setLoginPhone(phone);
        setLoginPassword(forgotNewPassword);

        setTimeout(() => {
          setTab('login');
          setSuccessMsg('تم حفظ كلمة المرور الجديدة! يمكنك تسجيل الدخول الآن.');
        }, 1200);
      } else {
        setErrorMsg(res.error || 'تعذر إعادة تعيين كلمة المرور');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'حدث خطأ أثناء إعادة ضبط كلمة المرور');
    } finally {
      setIsLoading(false);
    }
  };

  // ============================================================
  // UI
  // ============================================================

  return (
    <div 
      className="fixed inset-0 z-50 flex items-center justify-center p-0 sm:p-4 bg-white sm:bg-slate-950/80 sm:backdrop-blur-sm animate-in fade-in duration-200"
      onClick={onClose}
    >

      {/* ======================================================
          Biometric Scanner
          ====================================================== */}

      {showBiometricScanner && (
        <div className="fixed inset-0 z-60 flex items-center justify-center p-4 bg-slate-950/85 backdrop-blur-md">

          <div className="w-full max-w-xs bg-slate-900 border border-slate-700/80 rounded-3xl p-6 text-center text-white space-y-5 shadow-2xl relative">

            <button
              type="button"
              onClick={() =>
                setShowBiometricScanner(false)
              }
              className="absolute top-4 left-4 p-1.5 rounded-full bg-slate-800 text-slate-400 hover:text-white"
            >
              <X className="w-4 h-4" />
            </button>

            <div className="pt-2">
              <h4 className="text-base font-black">
                {tr.scannerTitle}
              </h4>

              <p className="text-xs text-slate-400 mt-1">
                {tr.scannerSubtitle}
              </p>
            </div>

            {/* Fingerprint */}
            <div className="relative w-28 h-28 mx-auto flex items-center justify-center">

              {scannerStatus ===
                'scanning' && (
                <>
                  <div className="absolute inset-0 rounded-full border-2 border-emerald-500/40 animate-ping opacity-50" />

                  <div className="absolute -inset-2 rounded-full border border-emerald-400/20 animate-pulse" />
                </>
              )}

              <div
                className={`w-24 h-24 rounded-full flex items-center justify-center transition-all duration-300 ${
                  scannerStatus ===
                  'success'
                    ? 'bg-emerald-600 text-white ring-4 ring-emerald-400/40'
                    : scannerStatus ===
                      'failed'
                    ? 'bg-rose-600 text-white ring-4 ring-rose-400/40'
                    : 'bg-emerald-500/10 text-emerald-400 border-2 border-emerald-500/50'
                }`}
              >
                {scannerStatus ===
                'success' ? (
                  <CheckCircle2 className="w-12 h-12 animate-in zoom-in" />
                ) : (
                  <Fingerprint className="w-14 h-14 animate-pulse" />
                )}
              </div>
            </div>

            <div className="space-y-1">

              <p
                className={`text-sm font-black ${
                  scannerStatus ===
                  'success'
                    ? 'text-emerald-400'
                    : scannerStatus ===
                      'failed'
                    ? 'text-rose-400'
                    : 'text-slate-200'
                }`}
              >
                {scannerStatus ===
                  'scanning' &&
                  tr.scannerScanning}

                {scannerStatus ===
                  'success' &&
                  tr.scannerSuccess}

                {scannerStatus ===
                  'failed' &&
                  tr.scannerFailed}
              </p>

              <p className="text-[11px] text-slate-500">
                {tr.scannerQuick}
              </p>
            </div>

            <button
              type="button"
              onClick={() =>
                setShowBiometricScanner(false)
              }
              className="w-full py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-bold text-slate-300 transition-colors cursor-pointer"
            >
              {tr.scannerCancel}
            </button>

          </div>
        </div>
      )}

      {/* ======================================================
          Main Auth Card - Full screen on mobile devices
          ====================================================== */}

      <div 
        dir={lang === 'ar' ? 'rtl' : 'ltr'}
        className={`w-full h-full sm:h-auto sm:max-h-[92vh] sm:max-w-md bg-white sm:rounded-3xl sm:shadow-2xl sm:border sm:border-slate-200/90 overflow-hidden flex flex-col pb-safe ${
          lang === 'ar' ? 'text-right' : 'text-left'
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}

        <div className="bg-gradient-to-br from-slate-900 via-slate-800 to-slate-950 p-5 sm:p-6 pt-[calc(1.25rem+env(safe-area-inset-top,0px))] sm:pt-6 text-white relative shrink-0">

          <div className="flex items-center justify-between gap-3">

            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-2xl bg-white p-0.5 shadow-md shadow-emerald-500/20 shrink-0 flex items-center justify-center">
                <img
                  src="/logo.png"
                  alt="Orderi Logo"
                  className="w-full h-full object-cover rounded-[14px]"
                />
              </div>

              <div>
                <div className="flex items-center gap-2">
                  <h3 className="text-lg font-black tracking-tight text-white">
                    {tr.title}
                  </h3>
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-black bg-emerald-500 text-slate-950">
                    {tr.countryBadge}
                  </span>
                </div>
                <p className="text-xs text-slate-300 mt-0.5">
                  {tr.subtitle}
                </p>
              </div>
            </div>

            {/* Language Switcher: العربية | English */}
            <div className="inline-flex rounded-xl bg-white/10 p-1 border border-white/15 shrink-0 self-start">
              <button
                type="button"
                onClick={() => handleSetLanguage('ar')}
                className={`px-2.5 py-1 rounded-lg text-xs font-black transition-all cursor-pointer ${
                  lang === 'ar'
                    ? 'bg-white text-slate-950 shadow-xs'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                العربية
              </button>
              <button
                type="button"
                onClick={() => handleSetLanguage('en')}
                className={`px-2.5 py-1 rounded-lg text-xs font-black transition-all cursor-pointer ${
                  lang === 'en'
                    ? 'bg-white text-slate-950 shadow-xs'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                English
              </button>
            </div>

          </div>

          {/* Tabs */}

          {tab === 'login' || tab === 'activate' ? (
            <div className="grid grid-cols-2 gap-1.5 p-1 bg-white/10 rounded-2xl mt-4 border border-white/10">

              <button
                type="button"
                onClick={() => {
                  setTab('login');
                  setErrorMsg('');
                  setSuccessMsg('');
                }}
                className={`py-2 px-1 text-center text-xs font-bold rounded-xl transition-all cursor-pointer ${
                  tab === 'login'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-300 hover:text-white hover:bg-white/5'
                }`}
              >
                {tr.tabLogin}
              </button>

              <button
                type="button"
                onClick={() => {
                  setTab('activate');
                  setErrorMsg('');
                  setSuccessMsg('');
                }}
                className={`py-2 px-1 text-center text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1 cursor-pointer ${
                  tab === 'activate'
                    ? 'bg-emerald-500 text-slate-950 font-black shadow-xs'
                    : 'text-emerald-300 hover:text-emerald-200 hover:bg-white/5'
                }`}
              >
                <KeyRound className="w-3.5 h-3.5 shrink-0" />
                <span>{tr.tabActivate}</span>
              </button>

            </div>
          ) : (
            <div className="flex items-center justify-between p-2 bg-white/10 rounded-2xl mt-4 border border-white/10">
              <div className="flex items-center gap-2 text-white font-black text-xs px-2">
                {tab === 'register' ? (
                  <User className="w-4 h-4 text-emerald-400 shrink-0" />
                ) : (
                  <KeyRound className="w-4 h-4 text-emerald-400 shrink-0" />
                )}
                <span>{tab === 'register' ? tr.tabRegister : tr.forgotTitle}</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setTab('login');
                  setErrorMsg('');
                  setSuccessMsg('');
                }}
                className="text-xs font-bold text-emerald-300 hover:text-white flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 transition-all cursor-pointer"
              >
                <span>{tr.backToLogin}</span>
                <ArrowRight className="w-3.5 h-3.5 rtl:rotate-180" />
              </button>
            </div>
          )}
        </div>

        {/* Content */}

        <div className="p-5 sm:p-6 overflow-y-auto space-y-4 flex-1">

          {/* Error */}

          {errorMsg && (
            <div className="flex items-center gap-2 p-3 rounded-2xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-bold animate-in fade-in">

              <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />

              <span>{errorMsg}</span>

            </div>
          )}

          {/* Success */}

          {successMsg && (
            <div className="flex items-center gap-2 p-3 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-bold animate-in fade-in">

              <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />

              <span>{successMsg}</span>

            </div>
          )}

          {/* ==================================================
              LOGIN
              ================================================== */}

          {tab === 'login' && (
            <form
              onSubmit={handleLogin}
              className="space-y-4"
            >

              {/* Phone */}

              <div className="space-y-1.5">

                <label className="text-xs font-bold text-slate-700 block">
                  {tr.phoneLabel}
                </label>

                <div className="relative flex items-center">

                  <input
                    type="tel"
                    value={loginPhone}
                    onChange={(e) =>
                      setLoginPhone(
                        e.target.value
                      )
                    }
                    placeholder="3XXXXXXX"
                    dir="ltr"
                    autoComplete="tel"
                    className="w-full pl-4 pr-24 py-3 rounded-2xl border border-slate-200 bg-slate-50 font-bold text-sm text-slate-900 focus:bg-white focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 outline-none"
                  />

                  <div className={`absolute ${lang === 'ar' ? 'right-3 border-l pr-0 pl-2.5' : 'right-3 border-l pr-0 pl-2.5'} flex items-center gap-1.5 text-xs font-black text-slate-600 border-slate-200`}>
                    <span>🇧🇭 +973</span>
                  </div>

                </div>
                <span className="text-[10px] text-emerald-700 font-semibold block">
                  {tr.phoneHint}
                </span>
              </div>

              {/* Password */}

              <div className="space-y-1.5">

                <div className="flex items-center justify-between">

                  <label className="text-xs font-bold text-slate-700">
                    {tr.passwordLabel}
                  </label>

                  <span className="text-[11px] text-slate-400 font-normal">
                    {tr.passwordHint}
                  </span>

                </div>

                <div className="relative flex items-center">

                  <input
                    type={
                      showPassword
                        ? 'text'
                        : 'password'
                    }
                    value={loginPassword}
                    onChange={(e) =>
                      setLoginPassword(
                        e.target.value
                      )
                    }
                    placeholder={tr.passwordPlaceholder}
                    autoComplete="current-password"
                    className="w-full px-4 py-3 rounded-2xl border border-slate-200 bg-slate-50 font-bold text-sm text-slate-900 focus:bg-white focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 outline-none"
                  />

                  <button
                    type="button"
                    onClick={() =>
                      setShowPassword(
                        !showPassword
                      )
                    }
                    className={`absolute ${lang === 'ar' ? 'left-3' : 'right-3'} text-slate-400 hover:text-slate-600 p-1`}
                  >
                    {showPassword ? (
                      <EyeOff className="w-4 h-4" />
                    ) : (
                      <Eye className="w-4 h-4" />
                    )}
                  </button>

                </div>

                {/* Forgot Password & Create New Account Links */}
                <div className="flex flex-nowrap items-center justify-between gap-1.5 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setForgotPhone(loginPhone || '');
                      setForgotOtp('');
                      setForgotNewPassword('');
                      setForgotConfirmPassword('');
                      setTab('forgot');
                      setErrorMsg('');
                      setSuccessMsg('');
                    }}
                    className="text-[11px] sm:text-xs font-bold text-emerald-600 hover:text-emerald-700 hover:underline inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                  >
                    <HelpCircle className="w-3.5 h-3.5 shrink-0 text-emerald-600" />
                    <span>{tr.forgotPassword}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setTab('register');
                      setErrorMsg('');
                      setSuccessMsg('');
                    }}
                    className="text-[11px] sm:text-xs font-semibold text-slate-600 hover:text-emerald-700 transition-colors cursor-pointer inline-flex items-center gap-1 whitespace-nowrap shrink-0"
                  >
                    <span>{tr.noAccountPrompt}</span>
                    <span className="font-black text-emerald-600 underline underline-offset-2">
                      {tr.createNewAccount}
                    </span>
                  </button>
                </div>
              </div>

              {/* Biometric: Face ID (Camera) & Fingerprint */}
              <div className="pt-1 space-y-2">
                <div className="flex items-center gap-2">
                  <div className="h-px bg-slate-200 flex-1" />
                  <span className="text-[10px] font-bold text-slate-400">
                    {lang === 'ar' ? 'أو الدخول البيومتري السريع' : 'Or Quick Biometric Login'}
                  </span>
                  <div className="h-px bg-slate-200 flex-1" />
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setShowFaceBiometricModal(true)}
                    disabled={isLoading}
                    className="py-3 px-2 rounded-2xl bg-gradient-to-r from-emerald-50 to-teal-50 border border-emerald-300 hover:border-emerald-400 text-emerald-950 font-black text-xs flex items-center justify-center gap-1.5 hover:bg-emerald-100/60 shadow-xs transition-all active:scale-[0.98] disabled:opacity-50 min-h-[44px] cursor-pointer"
                    title="تسجيل الدخول ببصمة الوجه عبر الكاميرا"
                  >
                    <Camera className="w-4 h-4 text-emerald-600 shrink-0" />
                    <span className="truncate">{tr.faceBtn}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleTriggerBiometrics}
                    disabled={isLoading || showBiometricScanner}
                    className="py-3 px-2 rounded-2xl bg-gradient-to-r from-teal-50 to-emerald-50 border border-emerald-300 hover:border-emerald-400 text-emerald-950 font-black text-xs flex items-center justify-center gap-1.5 hover:bg-emerald-100/60 shadow-xs transition-all active:scale-[0.98] disabled:opacity-50 min-h-[44px] cursor-pointer"
                    title="تسجيل الدخول بمستشعر بصمة الإصبع"
                  >
                    <Fingerprint className="w-4 h-4 text-emerald-600 shrink-0" />
                    <span className="truncate">{tr.fingerprintBtn}</span>
                  </button>
                </div>
              </div>

              {/* Login */}

              <div className="pt-2">

                <button
                  type="submit"
                  disabled={isLoading}
                  className="w-full py-3.5 px-6 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-sm shadow-lg shadow-emerald-600/25 transition-all flex items-center justify-center gap-2 active:scale-[0.98] disabled:opacity-50"
                >
                  <Lock className="w-4 h-4" />

                  <span>
                    {isLoading
                      ? tr.loggingIn
                      : tr.loginBtn}
                  </span>

                </button>

              </div>

              {/* Server information */}

              <div className="p-3 rounded-2xl bg-slate-50 border border-slate-200 text-center">

                <span className="text-[11px] text-slate-500">
                  {tr.serverVerify}
                </span>

              </div>

            </form>
          )}

          {/* ==================================================
              REGISTER
              ================================================== */}

          {tab === 'register' && (
            <form
              onSubmit={handleRegister}
              className="space-y-3.5"
            >

              {/* Name */}

              <div className="space-y-1">

                <label className="text-xs font-bold text-slate-700 block">
                  {tr.nameLabel}
                </label>

                <div className="relative flex items-center">

                  <input
                    type="text"
                    value={regName}
                    onChange={(e) =>
                      setRegName(
                        e.target.value
                      )
                    }
                    placeholder={tr.namePlaceholder}
                    autoComplete="name"
                    className="w-full px-4 py-2.5 rounded-2xl border border-slate-200 bg-slate-50 font-bold text-xs text-slate-900 focus:bg-white focus:ring-2 focus:ring-emerald-500/20"
                  />

                  <User className={`w-4 h-4 text-slate-400 absolute ${lang === 'ar' ? 'left-3.5' : 'right-3.5'}`} />

                </div>
              </div>

              {/* Phone */}

              <div className="space-y-1">

                <label className="text-xs font-bold text-slate-700 block">
                  {tr.regPhoneLabel}
                </label>

                <div className="relative flex items-center">

                  <input
                    type="tel"
                    value={regPhone}
                    onChange={(e) =>
                      setRegPhone(
                        e.target.value
                      )
                    }
                    placeholder="3XXXXXXX"
                    dir="ltr"
                    autoComplete="tel"
                    className="w-full pl-4 pr-24 py-2.5 rounded-2xl border border-slate-200 bg-slate-50 font-bold text-xs text-slate-900 focus:bg-white focus:ring-2 focus:ring-emerald-500/20"
                  />

                  <div className={`absolute ${lang === 'ar' ? 'right-3 border-l pr-0 pl-2' : 'right-3 border-l pr-0 pl-2'} flex items-center gap-1 text-xs font-black text-slate-600 border-slate-200`}>
                    <span>🇧🇭 +973</span>
                  </div>

                </div>
                <span className="text-[10px] text-emerald-700 font-semibold block">
                  {tr.regPhoneHint}
                </span>
              </div>

              {/* Password */}

              <div className="space-y-1">

                <label className="text-xs font-bold text-slate-700 block">
                  {tr.regPasswordLabel}
                </label>

                <div className="relative flex items-center">

                  <input
                    type={
                      showPassword
                        ? 'text'
                        : 'password'
                    }
                    value={regPassword}
                    onChange={(e) =>
                      setRegPassword(
                        e.target.value
                      )
                    }
                    placeholder={tr.regPasswordPlaceholder}
                    autoComplete="new-password"
                    className="w-full px-4 py-2.5 rounded-2xl border border-slate-200 bg-slate-50 font-bold text-xs text-slate-900 focus:bg-white focus:ring-2 focus:ring-emerald-500/20"
                  />

                  <button
                    type="button"
                    onClick={() =>
                      setShowPassword(
                        !showPassword
                      )
                    }
                    className={`absolute ${lang === 'ar' ? 'left-3' : 'right-3'} text-slate-400 p-1`}
                  >
                    {showPassword ? (
                      <EyeOff className="w-4 h-4" />
                    ) : (
                      <Eye className="w-4 h-4" />
                    )}
                  </button>

                </div>

              </div>

              {/* Vehicle */}

              <div className="space-y-1.5">

                <label className="text-xs font-bold text-slate-700 block">
                  {tr.vehicleLabel}
                </label>

                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">

                  {[
                    {
                      id: 'car' as const,
                      label: tr.car,
                      icon: Car,
                    },
                    {
                      id: 'motorcycle' as const,
                      label: tr.bike,
                      icon: Bike,
                    },
                    {
                      id: 'pickup_minibus' as const,
                      label: tr.pickup,
                      icon: Bus,
                    },
                    {
                      id: 'six_wheel' as const,
                      label: tr.truck,
                      icon: Truck,
                    },
                    {
                      id: 'flatbed' as const,
                      label: tr.flatbed,
                      icon: CarTaxiFront,
                    },
                  ].map((v) => {
                    const Icon = v.icon;

                    const isSelected =
                      regVehicle ===
                      v.id;

                    return (
                      <button
                        key={v.id}
                        type="button"
                        onClick={() =>
                          setRegVehicle(
                            v.id
                          )
                        }
                        className={`p-2.5 rounded-xl border flex flex-col items-center justify-center gap-1 transition-all cursor-pointer ${
                          isSelected
                            ? 'bg-emerald-50 border-emerald-500 text-emerald-950 font-black shadow-2xs ring-2 ring-emerald-500/20'
                            : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                        }`}
                      >
                        <Icon
                          className={`w-4 h-4 ${
                            isSelected
                              ? 'text-emerald-600'
                              : 'text-slate-500'
                          }`}
                        />

                        <span className="text-[11px] font-bold">
                          {v.label}
                        </span>
                      </button>
                    );
                  })}

                </div>
              </div>

              {/* Optional Activation */}

              <div className="space-y-1">

                <label className="text-xs font-bold text-slate-700 flex items-center justify-between">

                  <span>
                    {tr.optActivationLabel}
                  </span>

                  <span className="text-[10px] text-slate-500 font-bold">
                    {tr.optional}
                  </span>

                </label>

                <input
                  type="text"
                  value={regActivationCode}
                  onChange={(e) =>
                    setRegActivationCode(
                      e.target.value.toUpperCase()
                    )
                  }
                  placeholder="ORD-XXXX-XXXX"
                  dir="ltr"
                  className="w-full px-4 py-2 rounded-xl border border-slate-200 bg-white font-mono font-bold text-xs text-slate-900 focus:ring-2 focus:ring-emerald-500/20"
                />

              </div>

              {/* Biometrics */}

              <label className="flex items-center gap-2 cursor-pointer pt-1">

                <input
                  type="checkbox"
                  checked={regBiometrics}
                  onChange={(e) =>
                    setRegBiometrics(
                      e.target.checked
                    )
                  }
                  className="w-4 h-4 rounded text-emerald-600 cursor-pointer"
                />

                <span className="text-xs text-slate-700 font-medium">
                  {tr.enableBiometrics}
                </span>

              </label>

              {/* Register */}

              <div className="pt-2">

                <button
                  type="submit"
                  disabled={isLoading}
                  className="w-full py-3.5 px-6 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-sm shadow-lg shadow-emerald-600/25 transition-all flex items-center justify-center gap-2 active:scale-[0.98] disabled:opacity-50 cursor-pointer"
                >

                  <BadgeCheck className="w-4 h-4" />

                  <span>
                    {isLoading
                      ? tr.registering
                      : tr.registerBtn}
                  </span>

                </button>

              </div>

              <div className="pt-1 text-center">
                <button
                  type="button"
                  onClick={() => {
                    setTab('login');
                    setErrorMsg('');
                    setSuccessMsg('');
                  }}
                  className="text-xs font-bold text-slate-600 hover:text-slate-900 underline py-1 cursor-pointer"
                >
                  {tr.backToLogin}
                </button>
              </div>

            </form>
          )}

          {/* ==================================================
              ACTIVATION
              ================================================== */}

          {tab === 'activate' && (
            <div className="space-y-4">

              <div className="p-4 rounded-2xl bg-gradient-to-br from-emerald-50 via-teal-50/50 to-white border border-emerald-200 space-y-2">

                <div className="flex items-center gap-2 font-black text-emerald-950 text-sm">

                  <KeyRound className="w-4 h-4 text-emerald-600" />

                  <span>
                    {tr.activateTitle}
                  </span>

                </div>

                <p className="text-xs text-slate-600 leading-relaxed">
                  {tr.activateDesc}
                </p>

              </div>

              {/* Code */}

              <div className="space-y-1.5">

                <label className="text-xs font-bold text-slate-700 block">
                  {tr.enterCodeLabel}
                </label>

                <div className="flex gap-2">

                  <input
                    type="text"
                    value={activationInput}
                    onChange={(e) =>
                      setActivationInput(
                        e.target.value.toUpperCase()
                      )
                    }
                    placeholder={tr.codePlaceholder}
                    dir="ltr"
                    className="flex-1 px-4 py-3 rounded-2xl border border-slate-200 bg-slate-50 font-mono font-black text-sm text-slate-900 focus:bg-white focus:ring-2 focus:ring-emerald-500/20"
                  />

                  <button
                    type="button"
                    onClick={() =>
                      void handleApplyActivation()
                    }
                    disabled={
                      isLoading ||
                      !activationInput.trim()
                    }
                    className="px-5 py-3 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-xs shadow-md transition-all shrink-0 active:scale-95 disabled:opacity-50 cursor-pointer"
                  >
                    {isLoading
                      ? tr.activating
                      : tr.activateBtn}
                  </button>

                </div>

              </div>

              {/* WhatsApp */}

              <div className="pt-0.5">

                <a
                  href={
                    ACTIVATION_WHATSAPP_LINK
                  }
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-full py-3.5 px-4 rounded-2xl bg-[#25D366] hover:bg-[#20ba59] text-white font-black text-xs sm:text-sm shadow-md shadow-[#25D366]/25 transition-all flex items-center justify-center gap-2 active:scale-[0.98] group"
                >

                  <WhatsAppIcon className="w-5 h-5 fill-current shrink-0 group-hover:scale-110 transition-transform" />

                  <span>
                    {tr.whatsappHelp}
                  </span>

                </a>

              </div>

              {/* Features */}

              <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200 text-xs space-y-1.5">

                <span className="font-black text-slate-800 block">
                  {tr.afterActivate}
                </span>

                <ul className="space-y-1 text-slate-600 text-[11px]">

                  <li className="flex items-center gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />

                    <span>
                      {tr.feature1}
                    </span>
                  </li>

                  <li className="flex items-center gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />

                    <span>
                      {tr.feature2}
                    </span>
                  </li>

                  <li className="flex items-center gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />

                    <span>
                      {tr.feature3}
                    </span>
                  </li>

                </ul>

              </div>

            </div>
          )}

          {/* ==================================================
              FORGOT PASSWORD / RESET
              ================================================== */}

          {tab === 'forgot' && (
            <form onSubmit={handleResetPassword} className="space-y-4 animate-in fade-in">
              <div className="p-4 rounded-2xl bg-gradient-to-br from-emerald-50 via-teal-50/40 to-white border border-emerald-200 space-y-1.5">
                <div className="flex items-center gap-2 font-black text-emerald-950 text-sm">
                  <KeyRound className="w-4 h-4 text-emerald-600" />
                  <span>{tr.forgotTitle}</span>
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  {tr.forgotDesc}
                </p>
              </div>

              {/* Phone */}
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-700 block">
                  {tr.forgotPhoneLabel}
                </label>
                <div className="relative flex items-center">
                  <input
                    type="tel"
                    value={forgotPhone}
                    onChange={(e) => setForgotPhone(e.target.value)}
                    placeholder="3XXXXXXX"
                    dir="ltr"
                    autoComplete="tel"
                    className="w-full pl-4 pr-24 py-3 rounded-2xl border border-slate-200 bg-slate-50 font-bold text-sm text-slate-900 focus:bg-white focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 outline-none"
                  />
                  <div className={`absolute ${lang === 'ar' ? 'right-3 border-l pr-0 pl-2.5' : 'right-3 border-l pr-0 pl-2.5'} flex items-center gap-1.5 text-xs font-black text-slate-600 border-slate-200`}>
                    <span>🇧🇭 +973</span>
                  </div>
                </div>
              </div>

              {/* Action buttons: Generate OTP & WhatsApp Support link */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                <button
                  type="button"
                  onClick={handleSendResetOtp}
                  disabled={isSendingOtp || !forgotPhone.trim()}
                  className="py-2.5 px-3 rounded-2xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs flex items-center justify-center gap-1.5 transition-all shadow-xs active:scale-95 disabled:opacity-50 cursor-pointer min-h-[44px]"
                >
                  <Send className="w-3.5 h-3.5 text-emerald-400" />
                  <span>{isSendingOtp ? tr.sendingOtp : tr.sendOtpBtn}</span>
                </button>

                <a
                  href={
                    forgotWhatsappLink ||
                    `https://wa.me/97333314353?text=${encodeURIComponent(
                      `السلام عليكم، نسيت كلمة المرور لحسابي في Orderi. رقم الهاتف: 973${forgotPhone || loginPhone}، يرجى تزويدي برمز التحقق أو المساعدة في استعادة الحساب`
                    )}`
                  }
                  target="_blank"
                  rel="noopener noreferrer"
                  className="py-2.5 px-3 rounded-2xl bg-[#25D366] hover:bg-[#20ba59] text-white font-bold text-xs flex items-center justify-center gap-1.5 transition-all shadow-xs active:scale-95 cursor-pointer text-center min-h-[44px]"
                >
                  <WhatsAppIcon className="w-4 h-4 fill-current shrink-0" />
                  <span className="truncate">{lang === 'ar' ? 'طلب كود عبر واتساب' : 'Request Code via WhatsApp'}</span>
                </a>
              </div>

              {/* OTP Input */}
              <div className="space-y-1.5 pt-1">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-bold text-slate-700">
                    {tr.otpLabel}
                  </label>
                  {forgotOtpGenerated && (
                    <span className="text-[11px] font-bold text-emerald-600 bg-emerald-50 px-2 py-0.5 rounded-md border border-emerald-200">
                      رمزك: {forgotOtpGenerated}
                    </span>
                  )}
                </div>
                <input
                  type="text"
                  value={forgotOtp}
                  onChange={(e) => setForgotOtp(e.target.value)}
                  placeholder={tr.otpPlaceholder}
                  dir="ltr"
                  maxLength={8}
                  className="w-full px-4 py-2.5 rounded-2xl border border-slate-200 bg-slate-50 font-mono font-bold text-sm text-slate-900 focus:bg-white focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 outline-none"
                />
              </div>

              {/* New Password */}
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-700 block">
                  {tr.newPasswordLabel}
                </label>
                <div className="relative flex items-center">
                  <input
                    type={showForgotNewPassword ? 'text' : 'password'}
                    value={forgotNewPassword}
                    onChange={(e) => setForgotNewPassword(e.target.value)}
                    placeholder={tr.newPasswordPlaceholder}
                    autoComplete="new-password"
                    className="w-full px-4 py-2.5 rounded-2xl border border-slate-200 bg-slate-50 font-bold text-sm text-slate-900 focus:bg-white focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setShowForgotNewPassword(!showForgotNewPassword)}
                    className={`absolute ${lang === 'ar' ? 'left-3' : 'right-3'} text-slate-400 hover:text-slate-600 p-1`}
                  >
                    {showForgotNewPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              {/* Confirm New Password */}
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-700 block">
                  {tr.confirmPasswordLabel}
                </label>
                <div className="relative flex items-center">
                  <input
                    type={showForgotConfirmPassword ? 'text' : 'password'}
                    value={forgotConfirmPassword}
                    onChange={(e) => setForgotConfirmPassword(e.target.value)}
                    placeholder={tr.confirmPasswordPlaceholder}
                    autoComplete="new-password"
                    className="w-full px-4 py-2.5 rounded-2xl border border-slate-200 bg-slate-50 font-bold text-sm text-slate-900 focus:bg-white focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setShowForgotConfirmPassword(!showForgotConfirmPassword)}
                    className={`absolute ${lang === 'ar' ? 'left-3' : 'right-3'} text-slate-400 hover:text-slate-600 p-1`}
                  >
                    {showForgotConfirmPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              {/* Reset Submit Button */}
              <div className="pt-2">
                <button
                  type="submit"
                  disabled={isLoading || !forgotPhone.trim() || !forgotOtp.trim() || !forgotNewPassword}
                  className="w-full py-3.5 px-6 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-sm shadow-lg shadow-emerald-600/25 transition-all flex items-center justify-center gap-2 active:scale-[0.98] disabled:opacity-50 cursor-pointer min-h-[48px]"
                >
                  <KeyRound className="w-4 h-4" />
                  <span>{isLoading ? tr.resetting : tr.resetBtn}</span>
                </button>
              </div>

              {/* Alternative Biometric Login Bypass */}
              <div className="pt-2 space-y-2">
                <div className="flex items-center gap-2">
                  <div className="h-px bg-slate-200 flex-1" />
                  <span className="text-[10px] font-bold text-slate-400">
                    {lang === 'ar' ? 'أو الدخول المباشر بالبصمة' : 'Or Direct Biometric Sign In'}
                  </span>
                  <div className="h-px bg-slate-200 flex-1" />
                </div>
                <p className="text-[11px] text-slate-500 text-center">
                  {tr.orBiometricBypass}
                </p>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setShowFaceBiometricModal(true)}
                    disabled={isLoading}
                    className="py-2.5 px-2 rounded-2xl bg-gradient-to-r from-emerald-50 to-teal-50 border border-emerald-300 hover:border-emerald-400 text-emerald-950 font-black text-xs flex items-center justify-center gap-1.5 hover:bg-emerald-100/60 shadow-xs transition-all active:scale-[0.98] disabled:opacity-50 min-h-[44px] cursor-pointer"
                  >
                    <Camera className="w-4 h-4 text-emerald-600 shrink-0" />
                    <span className="truncate">{tr.faceBtn}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleTriggerBiometrics}
                    disabled={isLoading}
                    className="py-2.5 px-2 rounded-2xl bg-gradient-to-r from-teal-50 to-emerald-50 border border-emerald-300 hover:border-emerald-400 text-emerald-950 font-black text-xs flex items-center justify-center gap-1.5 hover:bg-emerald-100/60 shadow-xs transition-all active:scale-[0.98] disabled:opacity-50 min-h-[44px] cursor-pointer"
                  >
                    <Fingerprint className="w-4 h-4 text-emerald-600 shrink-0" />
                    <span className="truncate">{tr.fingerprintBtn}</span>
                  </button>
                </div>
              </div>

              <div className="pt-1 text-center">
                <button
                  type="button"
                  onClick={() => {
                    setTab('login');
                    setErrorMsg('');
                    setSuccessMsg('');
                  }}
                  className="text-xs font-bold text-slate-600 hover:text-slate-900 underline py-1 cursor-pointer"
                >
                  {tr.backToLogin}
                </button>
              </div>
            </form>
          )}

        </div>

        {/* Footer */}
        <div className="p-4 bg-slate-50 border-t border-slate-200/80 flex items-center justify-between text-xs text-slate-500">
          <span>
            {tr.footerText}
          </span>

          <button
            type="button"
            onClick={onClose}
            className="font-bold text-slate-700 hover:text-slate-900 px-3 py-1.5 rounded-xl hover:bg-slate-200/60 transition-colors cursor-pointer"
          >
            {tr.continueBtn}
          </button>
        </div>

      </div>

      {/* Face Biometric Camera Scanner Modal */}
      <FaceBiometricModal
        isOpen={showFaceBiometricModal}
        onClose={() => setShowFaceBiometricModal(false)}
        onSuccess={(user) => {
          setShowFaceBiometricModal(false);
          onSuccess(user);
          onClose();
        }}
      />
    </div>
  );
}