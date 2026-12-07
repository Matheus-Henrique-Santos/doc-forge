<?php

namespace DocForge\Laravel;

use DocForge\Laravel\Http\Middleware\VerifyDocForgeSignature;
use Illuminate\Routing\Router;
use Illuminate\Support\ServiceProvider;

class DocForgeServiceProvider extends ServiceProvider
{
    public function register(): void
    {
        $this->mergeConfigFrom(__DIR__.'/../config/doc-forge.php', 'doc-forge');

        $this->app->singleton(DocForgeClient::class, fn ($app) => new DocForgeClient(
            (string) $app['config']->get('doc-forge.url'),
            (string) $app['config']->get('doc-forge.key'),
            (int) $app['config']->get('doc-forge.timeout', 90),
            (int) $app['config']->get('doc-forge.retries', 2),
        ));
    }

    public function boot(): void
    {
        $this->publishes([__DIR__.'/../config/doc-forge.php' => config_path('doc-forge.php')], 'doc-forge-config');

        $this->app->make(Router::class)->aliasMiddleware('docforge.webhook', VerifyDocForgeSignature::class);
    }
}
