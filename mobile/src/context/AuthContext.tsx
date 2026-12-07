import React, { createContext, useState, useEffect, useContext, useCallback } from 'react';
import * as LocalAuthentication from 'expo-local-authentication';
import { isAxiosError } from 'axios';
import { AppState } from 'react-native';
import { ACTIVITY_KEY, INACTIVITY_MS, lastActivityAt, beginActivitySession } from '../utils/sessionActivity';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { apiClient } from '../api/client';
import { clearCachedData } from '../utils/cache';
import { clearLegacySensitiveStorage, getProtectedItem, setProtectedItem, removeProtectedItem, SESSION_TOKEN_KEY } from '../utils/protectedStorage';

export interface Group {
  id: string;
  name: string;
  shareValue: number;
  interestRate: number;
  subscriptionStatus: string;
  contributionFreq?: string;
  socialFundAmount?: number;
  latePenalty?: number;
  hasPapo?: boolean;
  mandatoryPapoAmount?: number;
}


export interface Membership {
  id: string;
  role: string;
  groupId: string;
  group: Group;
}

export interface User {
  id: string;
  fullName: string;
  phone: string;
}

interface AuthContextType {
  user: User | null;
  group: Group | null;
  role: string | null;
  memberships: Membership[];
  token: string | null;
  loading: boolean;
  awaitingServerVerification: boolean;
  needsGroupSelection: boolean;
  signIn: (
    token: string,
    user: User,
    activeGroup: Group,
    activeRole: string,
    memberships: Membership[],
    forcePicker?: boolean
  ) => Promise<void>;
  updateUser: (updatedUser: User) => Promise<void>;
  chooseGroup: () => void;
  switchGroup: (targetGroupId: string) => Promise<void>;
  unlockOffline: () => Promise<boolean>;
  signOut: () => Promise<void>;
}

const offlineSessionKey = 'vifani_offline_session';
const offlineWindowMs = 24 * 60 * 60 * 1000;

type OfflineSession = { token: string; userId: string; groupId: string; role: string; expiresAt: number };

async function rememberOffline(token: string, userId: string, groupId: string, role: string) {
  const session: OfflineSession = { token, userId, groupId, role, expiresAt: Date.now() + offlineWindowMs };
  await setProtectedItem(offlineSessionKey, JSON.stringify(session));
}

const AuthContext = createContext<AuthContextType>({} as AuthContextType);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [group, setGroup] = useState<Group | null>(null);
  const [role, setRole] = useState<string | null>(null);
  const [memberships, setMemberships] = useState<Membership[]>([]);
  const [token, setToken] = useState<string | null>(null);
  const [awaitingServerVerification, setAwaitingServerVerification] = useState(false);
  const [loading, setLoading] = useState(true);
  const [needsGroupSelection, setNeedsGroupSelection] = useState(false);

  useEffect(() => {
    const loadSession = async () => {
      try {
        await clearLegacySensitiveStorage().catch(() => {});
        const [savedToken, savedUser, savedGroup, savedRole, savedMemberships, savedActivity] = await Promise.all([
          getProtectedItem(SESSION_TOKEN_KEY),
          AsyncStorage.getItem('vifani_user'),
          AsyncStorage.getItem('vifani_group'),
          AsyncStorage.getItem('vifani_role'),
          AsyncStorage.getItem('vifani_memberships'),
          AsyncStorage.getItem(ACTIVITY_KEY),
        ]);

        if (savedToken && savedActivity && Date.now() - Number(savedActivity) >= INACTIVITY_MS) {
          await removeProtectedItem(SESSION_TOKEN_KEY);
          return;
        }
        if (savedToken && savedUser && savedGroup) {
          beginActivitySession();
          const restoredUser: User = JSON.parse(savedUser);
          const restoredGroup: Group = JSON.parse(savedGroup);
          const restoredMemberships = savedMemberships ? JSON.parse(savedMemberships) : [];
          if (!restoredUser?.id || !restoredGroup?.id) return;
          setUser(restoredUser);
          setGroup(restoredGroup);
          setRole(savedRole);
          setMemberships(Array.isArray(restoredMemberships) ? restoredMemberships : []);
          setAwaitingServerVerification(true);
          setToken(savedToken);
        }
      } catch {
        // A failed session restore leaves the user at sign-in.
      } finally {
        setLoading(false);
      }
    };
    loadSession();
  }, []);

  const signIn = async (
    newToken: string,
    newUser: User,
    activeGroup: Group,
    activeRole: string,
    userMemberships: Membership[],
    forcePicker = false
  ) => {
    if (!newToken || !newUser?.id || !activeGroup?.id || !activeRole || !Array.isArray(userMemberships)) {
      throw new Error('Majibu ya kuingia hayajakamilika.');
    }
    try {
      await AsyncStorage.multiSet([
        ['vifani_user', JSON.stringify(newUser)],
        ['vifani_group', JSON.stringify(activeGroup)],
        ['vifani_role', activeRole],
        ['vifani_memberships', JSON.stringify(userMemberships)],
        [ACTIVITY_KEY, String(Date.now())],
      ]);
      await setProtectedItem(SESSION_TOKEN_KEY, newToken);
      await rememberOffline(newToken, newUser.id, activeGroup.id, activeRole).catch(() => {});
    } catch {
      throw new Error('Akaunti imethibitishwa, lakini simu imeshindwa kuhifadhi kipindi cha kuingia.');
    }

    beginActivitySession();
    setAwaitingServerVerification(false);
    setToken(newToken);
    setUser(newUser);
    setGroup(activeGroup);
    setRole(activeRole);
    setMemberships(userMemberships);
    setNeedsGroupSelection(forcePicker && userMemberships.length > 1);
  };

  const updateUser = async (updatedUser: User) => {
    await AsyncStorage.setItem('vifani_user', JSON.stringify(updatedUser));
    setUser(updatedUser);
  };

  const switchGroup = async (targetGroupId: string) => {
    if (targetGroupId === group?.id) {
      setNeedsGroupSelection(false);
      return;
    }
    const res = await apiClient.post('/auth/switch-group', { groupId: targetGroupId });
    const { token: newToken, activeGroup, activeRole } = res.data;
    if (!newToken || activeGroup?.id !== targetGroupId || !activeRole) {
      throw new Error('Majibu ya kubadili kikundi hayajakamilika.');
    }

    await AsyncStorage.multiSet([
      ['vifani_group', JSON.stringify(activeGroup)],
      ['vifani_role', activeRole],
    ]);
    await setProtectedItem(SESSION_TOKEN_KEY, newToken);
    if (user) await rememberOffline(newToken, user.id, targetGroupId, activeRole).catch(() => {});

    setAwaitingServerVerification(false);
    setToken(newToken);
    setGroup(activeGroup);
    setRole(activeRole);
    setNeedsGroupSelection(false);
  };

  const unlockOffline = async () => {
    const raw = await getProtectedItem(offlineSessionKey);
    const saved: OfflineSession | null = raw ? JSON.parse(raw) : null;
    if (!saved?.token || !Number.isFinite(saved.expiresAt) || saved.expiresAt <= Date.now()) return false;
    const verified = await LocalAuthentication.authenticateAsync({
      promptMessage: 'Thibitisha utambulisho kufungua Vifani Jamii',
      biometricsSecurityLevel: 'strong',
    });
    if (!verified.success) return false;
    const [userJson, groupJson, role, membershipJson] = await Promise.all([
      AsyncStorage.getItem('vifani_user'), AsyncStorage.getItem('vifani_group'),
      AsyncStorage.getItem('vifani_role'), AsyncStorage.getItem('vifani_memberships'),
    ]);
    const offlineUser: User | null = userJson ? JSON.parse(userJson) : null;
    const offlineGroup: Group | null = groupJson ? JSON.parse(groupJson) : null;
    if (offlineUser?.id !== saved.userId || offlineGroup?.id !== saved.groupId || !role || role !== saved.role) return false;
    const list = membershipJson ? JSON.parse(membershipJson) : [];
    await AsyncStorage.setItem(ACTIVITY_KEY, String(Date.now()));
    await setProtectedItem(SESSION_TOKEN_KEY, saved.token);
    beginActivitySession();
    setUser(offlineUser);
    setGroup(offlineGroup);
    setRole(role);
    setMemberships(Array.isArray(list) ? list : []);
    setAwaitingServerVerification(true);
    setToken(saved.token);
    return true;
  };

  const lockSession = useCallback(async () => {
    setAwaitingServerVerification(false);
    setToken(null);
    setUser(null);
    setGroup(null);
    setRole(null);
    setMemberships([]);
    setNeedsGroupSelection(false);
    clearCachedData();
    await removeProtectedItem(SESSION_TOKEN_KEY);
  }, []);

  const signOut = useCallback(async () => {
    setAwaitingServerVerification(false);
    setToken(null);
    setUser(null);
    setGroup(null);
    setRole(null);
    setMemberships([]);
    setNeedsGroupSelection(false);
    clearCachedData();
    await Promise.allSettled([
      removeProtectedItem(SESSION_TOKEN_KEY),
      removeProtectedItem(offlineSessionKey),
      AsyncStorage.multiRemove(['vifani_user', 'vifani_group', 'vifani_role', 'vifani_memberships']),
    ]);
  }, []);

  useEffect(() => {
    if (!token) return;
    let lastWritten = 0;
    const check = () => {
      const last = lastActivityAt();
      if (Date.now() - last >= INACTIVITY_MS) {
        void lockSession().catch(() => {});
      } else if (last !== lastWritten) {
        lastWritten = last;
        void AsyncStorage.setItem(ACTIVITY_KEY, String(last)).catch(() => {});
      }
    };
    const timer = setInterval(check, 1000);
    const subscription = AppState.addEventListener('change', check);
    return () => { clearInterval(timer); subscription.remove(); };
  }, [token, lockSession]);

  useEffect(() => {
    if (!token || !awaitingServerVerification) return;
    const controller = new AbortController();
    let checking = false;
    const verify = async () => {
      if (checking || controller.signal.aborted || AppState.currentState !== 'active') return;
      checking = true;
      try {
        await apiClient.get('/group/settings', {
          timeout: 6000, signal: controller.signal, headers: { Authorization: 'Bearer ' + token },
        });
        if (!controller.signal.aborted) setAwaitingServerVerification(false);
      } catch (error) {
        if (!controller.signal.aborted && isAxiosError(error) &&
          (error.response?.status === 401 || error.response?.data?.code === 'MEMBERSHIP_INACTIVE')) {
          await signOut();
        }
      } finally {
        checking = false;
      }
    };
    const subscription = AppState.addEventListener('change', () => { void verify(); });
    const timer = setInterval(() => { void verify(); }, 20000);
    void verify();
    return () => { controller.abort(); subscription.remove(); clearInterval(timer); };
  }, [awaitingServerVerification, signOut, token]);

  return (
    <AuthContext.Provider
      value={{
        user,
        group,
        role,
        memberships,
        token,
        loading,
        awaitingServerVerification,
        needsGroupSelection,
        signIn,
        updateUser,
        chooseGroup: () => setNeedsGroupSelection(memberships.length > 1),
        switchGroup,
        unlockOffline,
        signOut,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);
