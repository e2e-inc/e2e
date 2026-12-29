Pod::Spec.new do |s|
  s.name           = 'ShakeLab'
  s.version        = '1.0.0'
  s.summary        = 'Shake counter fixture for the e2e mobile benchmark'
  s.description    = s.summary
  s.license        = { :type => 'MIT' }
  s.author         = { 'e2e' => 'oskar@e2e.com' }
  s.homepage       = 'https://github.com/e2e-inc/e2e'
  s.platforms      = { :ios => '15.1' }
  s.source         = { :git => 'https://github.com/e2e-inc/e2e' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  s.frameworks = 'UIKit'
  s.source_files = '**/*.{h,m,mm,swift,hpp,cpp}'
end
