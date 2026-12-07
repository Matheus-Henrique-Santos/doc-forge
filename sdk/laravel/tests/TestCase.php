<?php

namespace DocForge\Laravel\Tests;

use DocForge\Laravel\DocForgeServiceProvider;
use Orchestra\Testbench\TestCase as Orchestra;

abstract class TestCase extends Orchestra
{
    protected function getPackageProviders($app): array
    {
        return [DocForgeServiceProvider::class];
    }

    protected function defineEnvironment($app): void
    {
        $app['config']->set('doc-forge.url', 'http://doc-forge.test');
        $app['config']->set('doc-forge.key', 'df_teste');
        $app['config']->set('doc-forge.webhook_secret', 'whsec_teste');
        $app['config']->set('doc-forge.retries', 1);
    }
}
