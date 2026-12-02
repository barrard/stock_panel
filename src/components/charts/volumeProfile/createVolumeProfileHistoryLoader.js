import API from '../../API';
import VolumeProfileHistoryCache from './VolumeProfileHistoryCache';
import VolumeProfileHistoryLoader from './VolumeProfileHistoryLoader';

// Ready for indicator lifecycle integration in Phase 4. An optional supplied cache can serve multiple charts.
export default function createVolumeProfileHistoryLoader({ onChange, cache, cacheOptions, ...loaderOptions }) {
    const historyCache = cache || new VolumeProfileHistoryCache({
        fetchHistory: API.rapi_requestVolumeProfileHistory,
        ...cacheOptions,
    });
    return new VolumeProfileHistoryLoader({ ...loaderOptions, onChange, cache: historyCache, ownsCache: !cache });
}
