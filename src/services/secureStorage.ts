import * as Keychain from 'react-native-keychain';
import AsyncStorage from '@react-native-async-storage/async-storage';

const KEYCHAIN_KEYS = new Set(['auth_token', 'jwt_token', '@current_user']);

/**
 * SecureStorage provides a unified API for storing sensitive data.
 * It uses react-native-keychain for tokens and fallbacks to AsyncStorage
 * for non-sensitive data or when Keychain is unavailable.
 */
export const SecureStorage = {
    /**
     * Stores a sensitive string (like a JWT) securely.
     */
    async setItem(key: string, value: string): Promise<boolean> {
        try {
            if (value === null || value === undefined) {
                await this.removeItem(key);
                return true;
            }

            // Use Keychain for specific sensitive keys
            if (KEYCHAIN_KEYS.has(key)) {
                await Keychain.setGenericPassword(key, value, {
                    service: key,
                    accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
                });
                return true;
            }

            // Fallback for other data
            await AsyncStorage.setItem(key, value);
            return true;
        } catch (error) {
            if (__DEV__) {console.error('SecureStorage: Error setting item', error);}
            return false;
        }
    },

    /**
     * Retrieves a string from secure storage.
     */
    async getItem(key: string): Promise<string | null> {
        try {
            if (KEYCHAIN_KEYS.has(key)) {
                const credentials = await Keychain.getGenericPassword({ service: key });
                if (credentials) {
                    return credentials.password;
                }
                // Migration: the token was stored in plaintext AsyncStorage before Keychain was
                // introduced. Move it into the Keychain and delete the plaintext copy right away —
                // just reading it left an unencrypted JWT on disk until the user happened to re-login.
                const legacy = await AsyncStorage.getItem(key);
                if (legacy) {
                    try {
                        await Keychain.setGenericPassword(key, legacy, {
                            service: key,
                            accessible: Keychain.ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
                        });
                        await AsyncStorage.removeItem(key);
                    } catch (migrationError) {
                        // Keychain unavailable (e.g. locked device): keep the legacy copy so the
                        // session survives, and try again on the next read.
                        if (__DEV__) {console.warn(`SecureStorage: could not migrate "${key}" to Keychain`, migrationError);}
                    }
                }
                return legacy;
            }

            return await AsyncStorage.getItem(key);
        } catch (error) {
            if (__DEV__) {console.error('SecureStorage: Error getting item', error);}
            return null;
        }
    },

    /**
     * Removes an item from storage.
     */
    async removeItem(key: string): Promise<boolean> {
        try {
            if (KEYCHAIN_KEYS.has(key)) {
                await Keychain.resetGenericPassword({ service: key });
            }
            await AsyncStorage.removeItem(key);
            return true;
        } catch (error) {
            if (__DEV__) {console.error('SecureStorage: Error removing item', error);}
            return false;
        }
    },
};
