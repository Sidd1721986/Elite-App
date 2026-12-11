module.exports = function (api) {
    api.cache(true);
    const isProduction =
        process.env.NODE_ENV === 'production' ||
        process.env.BABEL_ENV === 'production';

    return {
        presets: ['@react-native/babel-preset'],
        plugins: [
            // Tree-shake react-native-paper and strip console.* calls in production builds
            ...(isProduction ? ['react-native-paper/babel', 'transform-remove-console'] : []),
            // Reanimated plugin MUST be listed last
            'react-native-reanimated/plugin',
        ],
    };
};

