"""botocore.config.Config. Why every option is accepted: none changes anything here (retries, timeouts and pools are
the SDK's, and the simulated services answer once), but copied code passes them and a typo must still fail."""

_OPTIONS = ("region_name signature_version user_agent user_agent_extra user_agent_appid connect_timeout read_timeout "
            "parameter_validation max_pool_connections proxies proxies_config s3 s3_disable_express_session_auth "
            "retries client_cert inject_host_prefix endpoint_discovery_enabled use_dualstack_endpoint "
            "use_fips_endpoint ignore_configured_endpoint_urls defaults_mode tcp_keepalive "
            "request_min_compression_size_bytes disable_request_compression client_context_params "
            "sigv4a_signing_region_set request_checksum_calculation response_checksum_validation "
            "account_id_endpoint_mode auth_scheme_preference").split()
# Why these: botocore's defaults that code reads back
_DEFAULTS = {"connect_timeout": 60, "read_timeout": 60, "max_pool_connections": 10}


class Config:
    def __init__(self, *args, **kwargs):
        if len(args) > len(_OPTIONS):
            raise TypeError(f"Takes at most {len(_OPTIONS)} arguments ({len(args)} given)")
        given = dict(zip(_OPTIONS, args))
        for name in kwargs:
            if name not in _OPTIONS:
                raise TypeError(f"Got unexpected keyword argument '{name}'")
            if name in given:
                raise TypeError(f"Got multiple values for keyword argument '{name}'")
        self._given = {**given, **kwargs}
        for name in _OPTIONS:
            setattr(self, name, self._given.get(name, _DEFAULTS.get(name)))

    def merge(self, other_config):
        """A new Config with the other's given options on top."""
        return Config(**{**self._given, **other_config._given})
